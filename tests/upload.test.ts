import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The main goal of these tests: flows existing apps rely on keep working after the upload
// URL got bound to the file size.

const adminforthMock = vi.hoisted(() => {
  class AdminForthPlugin {
    adminforth: any;
    pluginInstanceId = 'test-plugin';

    constructor(public pluginOptions: any, _metaUrl: string) {}

    modifyResourceConfig(adminforth: any, resourceConfig: any) {
      this.adminforth = adminforth;
    }

    componentPath(file: string) {
      return `component:${file}`;
    }
  }

  const Filters = {
    EQ: (field: string, value: any) => ({ field, operator: 'eq', value }),
    LIKE: (field: string, value: any) => ({ field, operator: 'like', value }),
    AND: (subFilters: any[]) => ({ operator: 'and', subFilters }),
    OR: (subFilters: any[]) => ({ operator: 'or', subFilters }),
  };

  return {
    AdminForthPlugin,
    Filters,
    AllowedActionsEnum: { create: 'create', edit: 'edit' },
    ActionCheckSource: { CreateRequest: 'create', EditRequest: 'edit', CustomActionRequest: 'custom' },
    interpretResource: vi.fn(),
    suggestIfTypo: () => null,
    RateLimiter: class {},
  };
});

vi.mock('adminforth', () => adminforthMock);

const UploadPlugin = (await import('../index.js')).default;

function createStorageAdapter() {
  return {
    getUploadSignedUrl: vi.fn(async (key: string) => ({ uploadUrl: `https://storage/${key}?signed`, uploadExtraParams: {} })),
    getDownloadUrl: vi.fn(async (key: string) => `https://storage/${key}?download`),
    markKeyForDeletion: vi.fn(async () => {}),
    markKeyForNotDeletion: vi.fn(async () => {}),
    setupLifecycle: vi.fn(async () => {}),
  };
}

const ADMIN_USER = { pk: 'user-1', username: 'admin', dbUser: {} };

function setup({ isArray = false, records = [] as any[], allowed = { create: true, edit: true }, generation = undefined as any, visible = (_record: any) => true } = {}) {
  const storageAdapter = createStorageAdapter();
  // the hooks get records from core, the tests only keep them in memory
  // EQ never finds one path in a stored list, as in SQL databases. LIKE is a substring match, for an array column too
  const matches = (r: any, filter: any): boolean => {
    if (Array.isArray(filter)) return filter.every((f) => matches(r, f));
    const { field, operator, value, subFilters } = filter;
    if (operator === 'and') return subFilters.every((f: any) => matches(r, f));
    if (operator === 'or') return subFilters.some((f: any) => matches(r, f));
    return operator === 'like' ? String(r[field] ?? '').includes(value) : r[field] === value;
  };
  const get = async (filter: any) => resource.records.find((r) => matches(r, filter)) ?? null;
  const list = async (filter: any, limit: number) => resource.records.filter((r) => matches(r, filter)).slice(0, limit);
  const count = async (filter: any) => resource.records.filter((r) => matches(r, filter)).length;
  const getVisible = async (filter: any) => resource.records.find((r) => visible(r) && matches(r, filter)) ?? null;
  const resource = { records, get, list, count, asUser: () => ({ get: getVisible }) };
  const resourceConfig: any = {
    resourceId: 'photos',
    label: 'Photos',
    columns: [
      { name: 'id', primaryKey: true },
      { name: 'path', label: 'Path', showIn: { show: true, list: true }, ...(isArray && { isArray: { enabled: true } }) },
    ],
    hooks: {
      create: { afterSave: [] },
      edit: { afterSave: [] },
      delete: { afterSave: [] },
      show: { afterDatasourceResponse: [] },
      list: { afterDatasourceResponse: [] },
    },
  };
  const adminforth: any = { resource: () => resource };
  const plugin: any = new UploadPlugin({
    pathColumnName: 'path',
    storageAdapter,
    allowedFileExtensions: ['png', 'jpg'],
    maxFileSize: 1000,
    filePath: ({ originalFilename, originalExtension }: any) => `photos/${originalFilename}.${originalExtension}`,
    generation,
  } as any);
  plugin.modifyResourceConfig(adminforth, resourceConfig);
  plugin.validateConfigAfterDiscover(adminforth, resourceConfig);

  const endpoints: Record<string, any> = {};
  plugin.setupEndpoints({ endpoint: (definition: any) => { endpoints[definition.path] = definition.handler; } });
  const callEndpoint = (name: string, body: any, adminUser = ADMIN_USER) => {
    const response = { setStatus: vi.fn() };
    return endpoints[`/plugin/test-plugin/${name}`]({ body, adminUser, response });
  };

  adminforthMock.interpretResource.mockResolvedValue({ allowedActions: allowed });

  // after save hooks run on the stored state, like in core: the record is already updated or deleted
  const editRecord = async (id: string, updates: any) => {
    const record = resource.records.find((r) => r.id === id);
    const oldRecord = { ...record };
    Object.assign(record, updates);
    for (const hook of resourceConfig.hooks.edit.afterSave) {
      await hook({ updates, oldRecord });
    }
  };
  const deleteRecord = async (id: string) => {
    const record = resource.records.find((r) => r.id === id);
    resource.records = resource.records.filter((r) => r.id !== id);
    for (const hook of resourceConfig.hooks.delete.afterSave) {
      await hook({ record });
    }
  };
  const createRecord = async (record: any) => {
    resource.records.push(record);
    for (const hook of resourceConfig.hooks.create.afterSave) {
      await hook({ record });
    }
  };

  return { plugin, storageAdapter, resource, endpoints, callEndpoint, editRecord, deleteRecord, createRecord };
}

beforeEach(() => {
  adminforthMock.interpretResource.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('get_file_upload_url', () => {
  it('returns an upload URL for an allowed file, signed for its size and safe content type', async () => {
    const { callEndpoint, storageAdapter } = setup();

    const result = await callEndpoint('get_file_upload_url', {
      originalFilename: 'cat', originalExtension: 'png', contentType: 'image/png', size: 500,
    });

    expect(result).toMatchObject({ uploadUrl: 'https://storage/photos/cat.png?signed', contentType: 'image/png', filePath: 'photos/cat.png' });
    expect(storageAdapter.getUploadSignedUrl).toHaveBeenCalledWith('photos/cat.png', 'image/png', 1800, 500);
  });

  it('takes the content type from the extension, not from the client', async () => {
    const { callEndpoint, storageAdapter } = setup();

    const result = await callEndpoint('get_file_upload_url', {
      originalFilename: 'cat', originalExtension: 'png', contentType: 'text/html', size: 500,
    });

    expect(result.contentType).toBe('image/png');
    expect(storageAdapter.getUploadSignedUrl).toHaveBeenCalledWith('photos/cat.png', 'image/png', 1800, 500);
  });

  it('gives an edit check of the record an empty newRecord', async () => {
    const { callEndpoint } = setup({ records: [{ id: '1', owner_id: 'me' }] });
    adminforthMock.interpretResource.mockImplementation(async (_user: any, _resource: any, { oldRecord, newRecord }: any) => (
      { allowedActions: { edit: oldRecord.owner_id === 'me' && !('owner_id' in newRecord) } }
    ));

    expect(await callEndpoint('get_file_upload_url', {
      originalFilename: 'cat', originalExtension: 'png', contentType: 'image/png', size: 500, recordPk: '1',
    })).toMatchObject({ filePath: 'photos/cat.png' });
  });

  it('keeps rejecting not allowed extensions and too big files', async () => {
    const { callEndpoint, storageAdapter } = setup();

    expect(await callEndpoint('get_file_upload_url', {
      originalFilename: 'page', originalExtension: 'html', contentType: 'text/html', size: 10,
    })).toEqual({ error: expect.stringContaining('File extension "html" is not allowed') });
    expect(await callEndpoint('get_file_upload_url', {
      originalFilename: 'cat', originalExtension: 'png', contentType: 'image/png', size: 1001,
    })).toEqual({ error: expect.stringContaining('File size 1001 is too large') });
    expect(storageAdapter.getUploadSignedUrl).not.toHaveBeenCalled();
  });
});

describe('file types the browser or the plugin does not know', () => {
  it('uploads a file without a browser content type and names an unknown extension instead of throwing', async () => {
    const { callEndpoint, plugin, storageAdapter } = setup();
    plugin.options.allowedFileExtensions = undefined;
    plugin.options.contentTypeByExtension = { step: 'model/step' };
    const file = { originalFilename: 'part', contentType: '', size: 500 };

    expect(await callEndpoint('get_file_upload_url', { ...file, originalExtension: 'step' })).toMatchObject({ contentType: 'model/step' });
    expect(await callEndpoint('get_file_upload_url', { ...file, originalExtension: 'dwg' })).toEqual({ error: 'File extension "dwg" is not supported' });
    expect(storageAdapter.getUploadSignedUrl).toHaveBeenCalledTimes(1);
  });
});

describe('server-side callers', () => {
  it('getFileUploadUrl without size (e.g. oauth avatars) is not limited, as before', async () => {
    const { plugin, storageAdapter } = setup();

    const result = await plugin.getFileUploadUrl('avatar', 'image/png', null, 'png', null);

    expect(result.error).toBeUndefined();
    expect(storageAdapter.getUploadSignedUrl).toHaveBeenCalledWith('photos/avatar.png', 'image/png', 1800, undefined);
  });

  it('getUploadUrl without size keeps working without the size in the URL', async () => {
    const { plugin, storageAdapter } = setup();

    await plugin.getUploadUrl({ filename: 'cat.png', contentType: 'image/png' });

    expect(storageAdapter.getUploadSignedUrl).toHaveBeenCalledWith('photos/cat.png', 'image/png', 1800, undefined);
  });

  it('uploadFromBufferToNewRecord signs the exact buffer size', async () => {
    const { plugin, storageAdapter } = setup();
    plugin.adminforth.createResourceRecord = vi.fn(async ({ record }: any) => ({ createdRecord: { id: 'new', ...record } }));
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    await plugin.uploadFromBufferToNewRecord({ filename: 'cat.png', contentType: 'image/png', buffer: Buffer.alloc(300), adminUser: ADMIN_USER });

    expect(storageAdapter.getUploadSignedUrl).toHaveBeenCalledWith('photos/cat.png', 'image/png', 1800, 300);
    expect(fetchMock).toHaveBeenCalledWith('https://storage/photos/cat.png?signed', expect.objectContaining({ method: 'PUT' }));
  });
});

describe('cleanup marks', () => {
  it('a saved file is kept, as before', async () => {
    const { createRecord, storageAdapter } = setup();

    await createRecord({ id: '1', path: 'photos/new.png' });

    expect(storageAdapter.markKeyForNotDeletion).toHaveBeenCalledWith('photos/new.png');
  });

  it('replacing a file marks the old one for deletion and keeps the new one, as before', async () => {
    const { editRecord, storageAdapter } = setup({ records: [{ id: '1', path: 'photos/old.png' }] });

    await editRecord('1', { path: 'photos/new.png' });

    expect(storageAdapter.markKeyForDeletion).toHaveBeenCalledWith('photos/old.png');
    expect(storageAdapter.markKeyForNotDeletion).toHaveBeenCalledWith('photos/new.png');
  });

  it('clearing a file marks it for deletion, as before', async () => {
    const { editRecord, storageAdapter } = setup({ records: [{ id: '1', path: 'photos/old.png' }] });

    await editRecord('1', { path: null });

    expect(storageAdapter.markKeyForDeletion).toHaveBeenCalledWith('photos/old.png');
  });

  it.each(['', undefined])('clearing a file with %j (e.g. an import or an own hook) marks it for deletion', async (path) => {
    const { storageAdapter, editRecord } = setup({ records: [{ id: '1', path: 'photos/old.png' }] });
    await editRecord('1', { path });
    expect(storageAdapter.markKeyForDeletion).toHaveBeenCalledWith('photos/old.png');
  });

  it('deleting a record marks its file for deletion, as before', async () => {
    const { deleteRecord, storageAdapter } = setup({ records: [{ id: '1', path: 'photos/old.png' }] });

    await deleteRecord('1');

    expect(storageAdapter.markKeyForDeletion).toHaveBeenCalledWith('photos/old.png');
  });

  it('editing other fields does not touch the file of an existing record', async () => {
    const { editRecord, storageAdapter } = setup({ records: [{ id: '1', path: 'photos/old.png', title: 'a' }] });

    await editRecord('1', { title: 'b' });

    expect(storageAdapter.markKeyForDeletion).not.toHaveBeenCalled();
    expect(storageAdapter.markKeyForNotDeletion).not.toHaveBeenCalled();
  });

  it('array column: only the removed file is marked, the kept ones are not', async () => {
    const { editRecord, storageAdapter } = setup({ isArray: true, records: [{ id: '1', path: ['photos/a.png', 'photos/b.png'] }] });

    await editRecord('1', { path: ['photos/a.png', 'photos/c.png'] });

    expect(storageAdapter.markKeyForDeletion).toHaveBeenCalledTimes(1);
    expect(storageAdapter.markKeyForDeletion).toHaveBeenCalledWith('photos/b.png');
    expect(storageAdapter.markKeyForNotDeletion).toHaveBeenCalledWith('photos/c.png');
  });

  it('deleting a clone keeps the file the original record still uses', async () => {
    const { deleteRecord, storageAdapter } = setup({ records: [{ id: '1', path: 'photos/a.png' }, { id: '2', path: 'photos/a.png' }] });

    await deleteRecord('2');

    expect(storageAdapter.markKeyForDeletion).not.toHaveBeenCalled();
  });

  it('array column: removing a file from a clone keeps it for the original record', async () => {
    const { editRecord, storageAdapter } = setup({
      isArray: true,
      records: [{ id: '1', path: ['photos/a.png', 'photos/b.png'] }, { id: '2', path: ['photos/a.png', 'photos/b.png'] }],
    });

    await editRecord('2', { path: ['photos/a.png'] });

    expect(storageAdapter.markKeyForDeletion).not.toHaveBeenCalled();
  });

});

describe('get-file-download-url', () => {
  it('signs a file of an existing record (edit preview, clone of a record)', async () => {
    const { callEndpoint } = setup({ records: [{ id: '1', path: 'photos/old.png' }] });

    expect(await callEndpoint('get-file-download-url', { filePath: 'photos/old.png' }))
      .toEqual({ url: 'https://storage/photos/old.png?download' });
  });

  it('still requires create or edit permission', async () => {
    const { callEndpoint } = setup({ records: [{ id: '1', path: 'photos/old.png' }], allowed: { create: false, edit: false } });

    expect(await callEndpoint('get-file-download-url', { filePath: 'photos/old.png' }))
      .toEqual({ error: 'You do not have permission to download this file' });
  });

  describe('of a column with several files', () => {
    const DENIED = { error: 'You do not have permission to download this file' };

    it('signs every file of the list', async () => {
      const { callEndpoint } = setup({ isArray: true, records: [{ id: '1', path: ['photos/a.png', 'photos/b.png'] }] });

      expect(await callEndpoint('get-file-download-url', { filePath: 'photos/a.png' })).toEqual({ url: 'https://storage/photos/a.png?download' });
      expect(await callEndpoint('get-file-download-url', { filePath: 'photos/b.png' })).toEqual({ url: 'https://storage/photos/b.png?download' });
    });

    it('finds the file when a record with a similar path goes first', async () => {
      const records = [{ id: '1', path: ['old/photos/a.png'] }, { id: '2', path: ['photos/a.png'] }];
      const { callEndpoint } = setup({ isArray: true, records, visible: (r) => r.id === '2' });

      expect(await callEndpoint('get-file-download-url', { filePath: 'photos/a.png' })).toEqual({ url: 'https://storage/photos/a.png?download' });
    });

    it('does not sign a path that is only a part of a stored one', async () => {
      const { callEndpoint, storageAdapter } = setup({ isArray: true, records: [{ id: '1', path: ['old/photos/a.png'] }] });

      expect(await callEndpoint('get-file-download-url', { filePath: 'photos/a.png' })).toEqual(DENIED);
      expect(storageAdapter.getDownloadUrl).not.toHaveBeenCalled();
    });

    it('does not sign a file of a record the user can not see', async () => {
      const records = [{ id: '1', path: ['old/photos/a.png'] }, { id: '2', path: ['photos/a.png'] }];
      const { callEndpoint, storageAdapter } = setup({ isArray: true, records, visible: (r) => r.id === '1' });

      expect(await callEndpoint('get-file-download-url', { filePath: 'photos/a.png' })).toEqual(DENIED);
      expect(storageAdapter.getDownloadUrl).not.toHaveBeenCalled();
    });
  });
});

describe('image generation', () => {
  it('starts with the reserved variables in the prompt, and still names a column that does not exist', () => {
    expect(() => setup({ generation: { generationPrompt: 'Photo for {{field}} of {{ resource }}, {{path}}' } })).not.toThrow();
    expect(() => setup({ generation: { generationPrompt: 'Photo of {{model}}' } })).toThrow('Field "model" specified in generationPrompt not found');
  });

  it('has no generation endpoints without the generation option, as their job crashed the process', () => {
    const { endpoints } = setup();

    expect(endpoints['/plugin/test-plugin/create-image-generation-job']).toBeUndefined();
    expect(endpoints['/plugin/test-plugin/get-file-download-url']).toBeDefined();
  });

  function setupGeneration() {
    const generate = vi.fn(async () => ({ imageURLs: ['https://ai/generated.png'] }));
    const generation = {
      adapter: { generate },
      countToGenerate: 1,
      outputSize: '1024x1024',
      attachFiles: () => ['https://cdn/ref-0.png', 'https://cdn/ref-1.png'],
    };
    return { generate, ...setup({ records: [{ id: '1', path: 'photos/old.png' }], generation }) };
  }

  it('builds the attachment URLs on the server: attachFiles by index, an uploaded file by its path', async () => {
    const { callEndpoint, generate } = setupGeneration();
    const { filePath } = await callEndpoint('get_file_upload_url', {
      originalFilename: 'cat', originalExtension: 'png', contentType: 'image/png', size: 500,
    });

    const result = await callEndpoint('create-image-generation-job', {
      prompt: 'a cat', recordId: '1', attachFileIndexes: [1], uploadedFilePaths: [filePath],
    });

    expect(result).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(generate).toHaveBeenCalled());
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({
      inputFiles: ['https://cdn/ref-1.png', 'https://storage/photos/cat.png?download'],
    }));
  });

  it('returns the source files of a record with the key 0', async () => {
    const attachFiles = async ({ record }: any) => [`https://storage/${record.path}?download`];
    const { callEndpoint } = setup({ records: [{ id: 0, path: 'photos/zero.png' }], generation: { attachFiles } });

    expect(await callEndpoint('get_attachment_files', { recordId: 0 })).toEqual({ files: ['https://storage/photos/zero.png?download'] });
    for (const recordId of [undefined, null, '']) {
      expect(await callEndpoint('get_attachment_files', { recordId })).toEqual({ error: 'Missing recordId' });
    }
  });

  it('returns the generated images when only a part of the variants fails, and fails the job when the adapter answers nothing', async () => {
    const { callEndpoint, generate, plugin } = setupGeneration();
    plugin.options.generation.countToGenerate = 2;
    const runJob = async () => {
      const { jobId } = await callEndpoint('create-image-generation-job', { prompt: 'a cat', attachFileIndexes: [], uploadedFilePaths: [] });
      return vi.waitFor(async () => {
        const { job } = await callEndpoint('get-image-generation-job-status', { jobId });
        expect(job.status).not.toBe('in_progress');
        return job;
      });
    };

    generate.mockRejectedValueOnce(new Error('overloaded'));
    expect(await runJob()).toEqual({ status: 'completed', images: ['https://ai/generated.png'], error: undefined });

    generate.mockResolvedValue(undefined as any);
    expect(await runJob()).toMatchObject({ status: 'failed', error: expect.stringContaining('Image generation failed') });
  });

  it('rejects a path which was not issued to the user, so neither a URL nor a key of another file reaches the generator', async () => {
    const { callEndpoint, generate } = setupGeneration();
    const { filePath } = await callEndpoint('get_file_upload_url', {
      originalFilename: 'cat', originalExtension: 'png', contentType: 'image/png', size: 500,
    }, { ...ADMIN_USER, pk: 'user-2' });

    for (const uploadedFilePath of ['http://169.254.169.254/latest/meta-data/', filePath]) {
      const result = await callEndpoint('create-image-generation-job', {
        prompt: 'a cat', recordId: '1', attachFileIndexes: [], uploadedFilePaths: [uploadedFilePath],
      });
      expect(result).toEqual({ ok: false, error: 'You can attach only files you uploaded' });
    }
    expect(generate).not.toHaveBeenCalled();
  });
});

describe('commit helpers', () => {
  // the helpers write as the system, the tests only check what reaches the record and the storage
  function setupCommit() {
    const ctx = setup({ records: [{ id: 'r1', path: 'photos/old.png' }] });
    const writer = {
      update: vi.fn(async () => ({})),
      create: vi.fn(async (record: any) => ({ createdRecord: { id: 'new', ...record } })),
    };
    (ctx.resource as any).asSystem = () => writer;
    return { ...ctx, writer };
  }

  it('commitUrlToUpdateExistingRecord rejects a path getUploadUrl did not issue, so no file of the bucket is read or marked for deletion', async () => {
    const { plugin, storageAdapter, writer } = setupCommit();

    await expect(plugin.commitUrlToUpdateExistingRecord({ recordId: 'r1', filePath: 'other-app/secret.pdf', adminUser: ADMIN_USER }))
      .rejects.toThrow('getUploadUrl');

    expect(writer.update).not.toHaveBeenCalled();
    expect(storageAdapter.getDownloadUrl).not.toHaveBeenCalled();
    expect(storageAdapter.markKeyForDeletion).not.toHaveBeenCalled();
  });

  it('commitUrlToNewRecord rejects a path getUploadUrl did not issue', async () => {
    const { plugin, storageAdapter, writer } = setupCommit();

    await expect(plugin.commitUrlToNewRecord({ filePath: 'other-app/secret.pdf', adminUser: ADMIN_USER }))
      .rejects.toThrow('getUploadUrl');

    expect(writer.create).not.toHaveBeenCalled();
    expect(storageAdapter.getDownloadUrl).not.toHaveBeenCalled();
    expect(storageAdapter.markKeyForNotDeletion).not.toHaveBeenCalled();
  });

  it('commits a path issued by getUploadUrl once, as the documented flow does', async () => {
    const { plugin, writer } = setupCommit();

    const { filePath } = await plugin.getUploadUrl({ recordId: 'r1', filename: 'cat.png', contentType: 'image/png' });
    const result = await plugin.commitUrlToUpdateExistingRecord({ recordId: 'r1', filePath, adminUser: ADMIN_USER });

    expect(result).toEqual({ path: 'photos/cat.png', previewUrl: 'https://storage/photos/cat.png?download' });
    expect(writer.update).toHaveBeenCalledWith('r1', { path: 'photos/cat.png' });
    await expect(plugin.commitUrlToUpdateExistingRecord({ recordId: 'r1', filePath, adminUser: ADMIN_USER }))
      .rejects.toThrow('getUploadUrl');
  });

  it('commitUrlToNewRecord commits a path issued by getUploadUrl', async () => {
    const { plugin, writer } = setupCommit();

    const { filePath } = await plugin.getUploadUrl({ filename: 'dog.png', contentType: 'image/png' });
    const result = await plugin.commitUrlToNewRecord({ filePath, adminUser: ADMIN_USER });

    expect(result).toEqual({ path: 'photos/dog.png', previewUrl: 'https://storage/photos/dog.png?download', newRecordPk: 'new' });
    expect(writer.create).toHaveBeenCalledWith({ path: 'photos/dog.png' });
  });
});
