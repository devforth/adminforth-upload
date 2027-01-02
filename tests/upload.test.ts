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
    IN: (field: string, value: any[]) => ({ field, operator: 'in', value }),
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
    encodeRecordId: ({ columns }: any, record: any) => columns.filter((c: any) => c.primaryKey).map((c: any) => record[c.name]).join('~'),
  };
});

vi.mock('adminforth', () => adminforthMock);

const UploadPlugin = (await import('../index.js')).default;

function createStorageAdapter() {
  return {
    getUploadSignedUrl: vi.fn(async (key: string) => ({ uploadUrl: `https://storage/${key}?signed`, uploadExtraParams: {} })),
    getDownloadUrl: vi.fn(async (key: string) => `https://storage/${key}?download`),
    getKeyAsDataURL: vi.fn(async () => ''),
    markKeyForDeletion: vi.fn(async () => {}),
    markKeyForNotDeletion: vi.fn(async () => {}),
    setupLifecycle: vi.fn(async () => {}),
    objectCanBeAccesedPublicly: vi.fn(async () => false),
  };
}

const ADMIN_USER = { pk: 'user-1', username: 'admin', dbUser: {} };

function setup({ isArray = false, records = [] as any[], allowed = { create: true, edit: true }, generation = undefined as any, visible = (_record: any) => true, appBeforeSave = [] as any[], keys = ['id'], databaseUrl = 'sqlite://test.db' } = {}) {
  const storageAdapter = createStorageAdapter();
  // the hooks get records from core, the tests only keep them in memory
  // EQ finds one path in a stored list only on MongoDB. LIKE is a substring match, for an array column too
  const matches = (r: any, filter: any): boolean => {
    if (Array.isArray(filter)) return filter.every((f) => matches(r, f));
    const { field, operator, value, subFilters } = filter;
    if (operator === 'and') return subFilters.every((f: any) => matches(r, f));
    if (operator === 'or') return subFilters.some((f: any) => matches(r, f));
    if (operator === 'eq' && databaseUrl.startsWith('mongodb') && Array.isArray(r[field])) return r[field].includes(value);
    if (operator === 'in') return value.includes(r[field]);
    return operator === 'like' ? String(r[field] ?? '').includes(value) : r[field] === value;
  };
  const get = async (filter: any) => resource.records.find((r) => matches(r, filter)) ?? null;
  const list = async (filter: any, limit: number) => resource.records.filter((r) => matches(r, filter)).slice(0, limit);
  const count = async (filter: any) => resource.records.filter((r) => matches(r, filter)).length;
  const getVisible = async (filter: any) => resource.records.find((r) => visible(r) && matches(r, filter)) ?? null;
  // writes of the upload helpers run the hooks too, like in core
  const asSystem = ({ adminUser, extra }: any) => ({
    create: (record: any) => createRecord({ id: 'new', ...record }, adminUser, extra),
    update: (id: string, updates: any) => editRecord(id, updates, adminUser, extra),
  });
  const resource = { records, get, list, count, asUser: () => ({ get: getVisible }), asSystem };
  const resourceConfig: any = {
    resourceId: 'photos',
    dataSource: 'db',
    label: 'Photos',
    columns: [
      ...keys.map((name) => ({ name, primaryKey: true })),
      { name: 'path', label: 'Path', showIn: { show: true, list: true }, ...(isArray && { isArray: { enabled: true } }) },
    ],
    hooks: {
      create: { beforeSave: [...appBeforeSave], afterSave: [] },
      edit: { beforeSave: [...appBeforeSave], afterSave: [] },
      delete: { afterSave: [] },
      show: { afterDatasourceResponse: [] },
      list: { afterDatasourceResponse: [] },
    },
  };
  const getPrimaryKeyFilters = (_resource: any, recordId: any) => {
    const values = keys.length > 1 ? recordId.split('~') : [recordId];
    if (values.length !== keys.length) {
      throw new Error('Record id is not valid');
    }
    return keys.map((field, i) => ({ field, operator: 'eq', value: values[i] }));
  };
  const adminforth: any = { resource: () => resource, activatedPlugins: [], connectors: { db: { getPrimaryKeyFilters } }, config: { dataSources: [{ id: 'db', url: databaseUrl }] } };
  const plugin: any = new UploadPlugin({
    pathColumnName: 'path',
    storageAdapter,
    allowedFileExtensions: ['png', 'jpg'],
    maxFileSize: 1000,
    filePath: ({ originalFilename, originalExtension }: any) => `photos/${originalFilename}.${originalExtension}`,
    generation,
  } as any);
  adminforth.activatedPlugins.push(plugin);
  plugin.modifyResourceConfig(adminforth, resourceConfig);
  plugin.validateConfigAfterDiscover(adminforth, resourceConfig);

  const endpoints: Record<string, any> = {};
  plugin.setupEndpoints({ endpoint: (definition: any) => { endpoints[definition.path] = definition.handler; } });
  const callEndpoint = (name: string, body: any, adminUser = ADMIN_USER) => {
    const response = { setStatus: vi.fn() };
    return endpoints[`/plugin/test-plugin/${name}`]({ body, adminUser, response });
  };

  adminforthMock.interpretResource.mockResolvedValue({ allowedActions: allowed });

  const beforeSaveError = async (hooks: any[], params: any) => {
    for (const hook of hooks) {
      const { ok, error } = await hook(params);
      if (!ok || error) return error ?? 'Operation aborted by hook';
    }
  };

  // after save hooks run on the stored state, like in core: the record is already updated or deleted
  // without adminUser it is a system write
  const editRecord = async (id: string, updates: any, adminUser?: any, extra?: any) => {
    const record = resource.records.find((r) => r.id === id);
    const oldRecord = { ...record };
    const error = await beforeSaveError(resourceConfig.hooks.edit.beforeSave, { updates, oldRecord, adminUser, extra });
    if (error) return { error };
    Object.assign(record, updates);
    for (const hook of resourceConfig.hooks.edit.afterSave) {
      await hook({ updates, oldRecord });
    }
    return {};
  };
  const deleteRecord = async (id: string) => {
    const record = resource.records.find((r) => r.id === id);
    resource.records = resource.records.filter((r) => r.id !== id);
    for (const hook of resourceConfig.hooks.delete.afterSave) {
      await hook({ record });
    }
  };
  const createRecord = async (record: any, adminUser?: any, extra?: any) => {
    const error = await beforeSaveError(resourceConfig.hooks.create.beforeSave, { record, adminUser, extra });
    if (error) return { error };
    resource.records.push(record);
    for (const hook of resourceConfig.hooks.create.afterSave) {
      await hook({ record });
    }
    return { createdRecord: record };
  };

  return { plugin, storageAdapter, resource, resourceConfig, adminforth, endpoints, callEndpoint, editRecord, deleteRecord, createRecord };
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

  it('keeps the file of a saved record when the same path gets a new upload', async () => {
    const body = { originalFilename: 'cat', originalExtension: 'png', contentType: 'image/png', size: 500 };
    const free = setup({ records: [{ id: 1, path: 'photos/dog.png' }] });
    await free.callEndpoint('get_file_upload_url', body);
    expect(free.storageAdapter.markKeyForNotDeletion).not.toHaveBeenCalled();

    const stored = setup({ records: [{ id: 1, path: 'photos/cat.png' }] });
    stored.storageAdapter.markKeyForNotDeletion.mockRejectedValueOnce(new Error('no such file'));
    const result = await stored.callEndpoint('get_file_upload_url', body);
    expect(stored.storageAdapter.markKeyForNotDeletion).toHaveBeenCalledWith('photos/cat.png');
    expect(result.uploadUrl).toBe('https://storage/photos/cat.png?signed');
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

describe('composite primary key', () => {
  const records = [{ ord: 'A', pos: '1', path: 'photos/one.png' }, { ord: 'A', pos: '2', path: 'photos/two.png' }];
  const file = { originalFilename: 'cat', originalExtension: 'png', contentType: 'image/png', size: 500 };

  it('finds the record by its full id', async () => {
    const { callEndpoint, plugin, resource } = setup({ keys: ['ord', 'pos'], records });
    const filePath = vi.spyOn(plugin.options, 'filePath');

    expect(await callEndpoint('get_file_upload_url', { ...file, recordPk: 'A~2' })).toMatchObject({ filePath: 'photos/cat.png' });
    expect(filePath).toHaveBeenCalledWith(expect.objectContaining({ record: resource.records[1] }));
  });

  it('refuses an id without all key parts like a record the user cannot see', async () => {
    const { callEndpoint } = setup({ keys: ['ord', 'pos'], records });
    const refused = { error: 'You do not have permission to upload files to this record' };

    expect(await callEndpoint('get_file_upload_url', { ...file, recordPk: 'A' })).toEqual(refused);
    expect(await callEndpoint('get_file_upload_url', { ...file, recordPk: 'A~3' })).toEqual(refused);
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

describe('storage setup at start', () => {
  const s3Error = (httpStatusCode?: number) => Object.assign(new Error('Could not check bucket'), { cause: { $metadata: { httpStatusCode } } });

  it('tries again after an outage and still fails for a wrong config', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { plugin, storageAdapter } = setup();
    for (const outage of [s3Error(), s3Error(503)]) {
      storageAdapter.setupLifecycle = vi.fn().mockRejectedValueOnce(outage).mockResolvedValue(undefined);
      await plugin.setupLifecycleRule();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(storageAdapter.setupLifecycle).toHaveBeenCalledTimes(2);
    }
    for (const wrongConfig of [s3Error(403), new Error('Bucket "b" does not exist')]) {
      storageAdapter.setupLifecycle = vi.fn().mockRejectedValue(wrongConfig);
      await expect(plugin.setupLifecycleRule()).rejects.toThrow(wrongConfig);
    }
    vi.useRealTimers();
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

describe('getKeyFromUrl', () => {
  it('cuts off exactly the base the storage puts before a key', async () => {
    const { plugin, storageAdapter } = setup();
    const cases: [string, string, string | null][] = [
      ['/admin/static/source/', '/admin/static/source/2026/a%20b.png', '2026/a b.png'],
      ['/admin/static/source/', 'https://admin.example.com/admin/static/source/2026/a.png?expires=1', '2026/a.png'],
      ['/files/', '/files/2026/a.png', '2026/a.png'],
      ['https://s3.example.com/bucket/', 'https://s3.example.com/bucket/2026/a.png#x', '2026/a.png'],
      ['https://cdn.example.com/assets/', 'https://cdn.example.com/other/a.png', null],
    ];
    for (const [base, url, key] of cases) {
      storageAdapter.getDownloadUrl = async (path: string) => `${base}${path}?signature=1`;
      expect(await plugin.getKeyFromUrl(url)).toBe(key);
    }

    plugin.options.preview = { previewUrl: ({ filePath }: any) => `https://img.example.com/w200/${filePath}` };
    expect(await plugin.getKeyFromUrl('https://img.example.com/w200/2026/a.png')).toBe('2026/a.png');
  });
});

describe('get-file-download-url', () => {
  it('signs a file of an existing record (edit preview, clone of a record)', async () => {
    const { callEndpoint } = setup({ records: [{ id: '1', path: 'photos/old.png' }] });

    expect(await callEndpoint('get-file-download-url', { filePath: 'photos/old.png' }))
      .toEqual({ url: 'https://storage/photos/old.png?download' });
  });

  const DENIED = { error: 'You do not have permission to download this file' };

  it('signs the exact stored path', async () => {
    const { callEndpoint, resource } = setup({ records: [{ id: '1', path: 'photos/A.png' }] });
    Object.assign(resource, { list: async () => resource.records, asUser: () => ({ get: async () => resource.records[0] }) });

    expect(await callEndpoint('get-file-download-url', { filePath: 'photos/A.png' })).toEqual({ url: 'https://storage/photos/A.png?download' });
    expect(await callEndpoint('get-file-download-url', { filePath: 'photos/a.png' })).toEqual(DENIED);
  });

  describe('of a column with several files', () => {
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

    it('does not sign a file when the user can not read the path column', async () => {
      const { callEndpoint, resource } = setup({ isArray: true, records: [{ id: '1', path: ['photos/a.png'] }] });
      const { get } = resource.asUser();
      // core refuses a filter by a hidden column
      resource.asUser = () => ({ get: async (filter: any) => {
        if (JSON.stringify(filter).includes('"path"')) throw new Error('Filter: column "path" cannot be used');
        return get(filter);
      } });

      expect(await callEndpoint('get-file-download-url', { filePath: 'photos/a.png' })).toEqual(DENIED);
    });

    it('finds the file when more than 100 records with the same or a longer path go first', async () => {
      const others = (path: (i: number) => string) => Array.from({ length: 150 }, (_, i) => ({ id: `other-${i}`, path: [path(i)] }));
      const own = { id: 'own', path: ['photos/a.png'] };
      const shared = setup({ isArray: true, records: [...others(() => 'photos/a.png'), own], visible: (r) => r.id === 'own' });
      const longer = setup({ isArray: true, records: [...others((i) => `${i}/photos/a.png`), own] });

      for (const { callEndpoint } of [shared, longer]) {
        expect(await callEndpoint('get-file-download-url', { filePath: 'photos/a.png' })).toEqual({ url: 'https://storage/photos/a.png?download' });
      }
    });

    it('looks for the exact path on MongoDB, so the search can use an index', async () => {
      const { callEndpoint, resource } = setup({ isArray: true, records: [{ id: '1', path: ['photos/a.png'] }], databaseUrl: 'mongodb://localhost/test' });
      const get = vi.fn(resource.asUser().get);
      resource.asUser = () => ({ get });

      expect(await callEndpoint('get-file-download-url', { filePath: 'photos/a.png' })).toEqual({ url: 'https://storage/photos/a.png?download' });
      expect(get.mock.calls).toEqual([[{ field: 'path', operator: 'eq', value: 'photos/a.png' }]]);
    });
  });
});

describe('get-file-preview-url', () => {
  const preview = { previewUrl: ({ filePath }: any) => `https://cdn/${filePath}?signed` };
  const refused = { error: 'You do not have permission to see this file' };

  it.each([[false, 'photos/a.png'], [true, ['photos/b.png', 'photos/a.png']]])('needs a record the user can see (list of files: %s)', async (isArray, path) => {
    const records = [{ id: '1', path }, { id: '2', path: isArray ? ['photos/hidden.png'] : 'photos/hidden.png' }];
    const { callEndpoint, plugin } = setup({ isArray, records, visible: (r) => r.id === '1' });
    plugin.options.preview = preview;

    expect(await callEndpoint('get-file-preview-url', { filePath: 'photos/a.png' })).toEqual({ url: 'https://cdn/photos/a.png?signed' });
    expect(await callEndpoint('get-file-preview-url', { filePath: 'photos/a' })).toEqual(refused);
    expect(await callEndpoint('get-file-preview-url', { filePath: 'photos/hidden.png' })).toEqual(refused);
  });

  it('gives a user the link of a file which this user has just uploaded', async () => {
    const { callEndpoint, plugin } = setup();
    plugin.options.preview = preview;
    await callEndpoint('get_file_upload_url', { originalFilename: 'fresh', originalExtension: 'png', contentType: 'image/png', size: 500 });

    expect(await callEndpoint('get-file-preview-url', { filePath: 'photos/fresh.png' })).toEqual({ url: 'https://cdn/photos/fresh.png?signed' });
    expect(await callEndpoint('get-file-preview-url', { filePath: 'photos/fresh.png' }, { ...ADMIN_USER, pk: 'user-2' })).toEqual(refused);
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

  it('attaches an uploaded file as a data URL when the storage adapter returns a path without a host', async () => {
    const { callEndpoint, generate, plugin, storageAdapter } = setupGeneration();
    storageAdapter.getDownloadUrl.mockResolvedValue('/static/photos/cat.png');
    storageAdapter.getKeyAsDataURL.mockResolvedValue('data:image/png;base64,AA==');
    const { filePath } = await callEndpoint('get_file_upload_url', {
      originalFilename: 'cat', originalExtension: 'png', contentType: 'image/png', size: 500,
    });

    await callEndpoint('create-image-generation-job', { prompt: 'a cat', attachFileIndexes: [], uploadedFilePaths: [filePath] });

    await vi.waitFor(() => expect(generate).toHaveBeenCalled());
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({ inputFiles: ['data:image/png;base64,AA=='] }));

    plugin.options.preview = { previewUrl: async () => 'https://cdn/cat.png' };
    await callEndpoint('create-image-generation-job', { prompt: 'a cat', attachFileIndexes: [], uploadedFilePaths: [filePath] });

    await vi.waitFor(() => expect(generate).toHaveBeenLastCalledWith(expect.objectContaining({ inputFiles: ['https://cdn/cat.png'] })));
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
    expect(await runJob()).toEqual({ status: 'completed', images: ['https://ai/generated.png'], warning: expect.stringContaining('overloaded') });
    expect(await runJob()).toEqual({ status: 'completed', images: ['https://ai/generated.png', 'https://ai/generated.png'] });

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

describe('files added to one record at the same time', () => {
  it('are all stored, also from a hook of such a write', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));
    const { plugin, resource, resourceConfig, storageAdapter } = setup({ isArray: true, records: [{ id: '1', path: ['photos/a.png'] }] });
    const add = (name: string) => plugin.uploadFromBufferToExistingRecord({ recordId: '1', filename: `${name}.png`, contentType: 'image/png', buffer: Buffer.alloc(3), adminUser: ADMIN_USER });
    resourceConfig.hooks.edit.afterSave.push(async ({ updates }: any) => {
      if (updates.path.at(-1) === 'photos/b.png') await add('from-a-hook');
    });

    await Promise.all(['b', 'c', 'd'].map(add));

    const added = ['photos/b.png', 'photos/c.png', 'photos/d.png', 'photos/from-a-hook.png'];
    expect([...resource.records[0].path].sort()).toEqual(['photos/a.png', ...added]);
    expect(storageAdapter.markKeyForDeletion).not.toHaveBeenCalled();
  });
});

describe('saving a path', () => {
  const REFUSED = { error: 'You can save only files you uploaded' };
  const VICTIM = { id: 'hidden', path: 'photos/secret.png' };
  const HOUR = 3_600_000;

  // every test takes its own file name, the issued paths live in the module
  const upload = async (callEndpoint: any, originalFilename: string, adminUser = ADMIN_USER) => (await callEndpoint(
    'get_file_upload_url', { originalFilename, originalExtension: 'png', contentType: 'image/png', size: 500 }, adminUser,
  )).filePath;

  afterEach(() => {
    vi.useRealTimers();
  });

  it('refuses to create a record with a file of a record the user can not see', async () => {
    const { createRecord, resource, storageAdapter } = setup({ records: [VICTIM], visible: (r) => r.id !== 'hidden' });

    expect(await createRecord({ id: '1', path: VICTIM.path }, ADMIN_USER)).toEqual(REFUSED);

    expect(resource.records).toEqual([VICTIM]);
    expect(storageAdapter.markKeyForNotDeletion).not.toHaveBeenCalled();
  });

  it('refuses to put such a file into an existing record', async () => {
    const { editRecord, resource } = setup({ records: [VICTIM, { id: '1', path: 'photos/own.png' }], visible: (r) => r.id !== 'hidden' });

    expect(await editRecord('1', { path: VICTIM.path }, ADMIN_USER)).toEqual(REFUSED);

    expect(resource.records[1].path).toBe('photos/own.png');
  });

  it.each([
    './photos/secret.png', '/photos/secret.png', '/srv/files/photos/secret.png', 'photos//secret.png', 'photos/x/../secret.png',
    '../files/photos/secret.png', 'x://../photos/secret.png', 'photos\\secret.png',
  ])('refuses the other form %s of such a path', async (path) => {
    const { createRecord } = setup({ records: [VICTIM], visible: () => false });

    expect(await createRecord({ id: '1', path }, ADMIN_USER)).toEqual(REFUSED);
  });

  it.each([true, false])('a file which only another upload column stores: saved only when visible there (%s)', async (isVisible) => {
    const { createRecord, adminforth } = setup();
    const path = 'documents/secret.pdf';
    adminforth.activatedPlugins.push({
      constructor: { name: 'UploadPlugin' }, storesOneOf: async (paths: string[]) => paths.includes(path), isFileVisible: async () => isVisible, options: { storageAdapter: createStorageAdapter() },
    });

    expect(await createRecord({ id: '1', path }, ADMIN_USER)).toEqual(isVisible ? { createdRecord: { id: '1', path } } : REFUSED);
  });

  it('saves the picture of the next row of an import, which the row before has just stored', async () => {
    let asked = 0;
    const { createRecord } = setup({ records: [VICTIM], visible: () => asked++ > 0 });

    expect(await createRecord({ id: '1', path: VICTIM.path }, ADMIN_USER)).toEqual({ createdRecord: { id: '1', path: VICTIM.path } });
  });

  it.each([false, true])('saves a new file whose name is a part of a stored one, array column: %s', async (isArray) => {
    const value = (path: string) => (isArray ? [path] : path);
    const { createRecord } = setup({ isArray, records: [{ ...VICTIM, path: value('photos/my-logo.png') }], visible: () => false });

    expect(await createRecord({ id: '1', path: value('logo.png') }, ADMIN_USER)).toEqual({ createdRecord: { id: '1', path: value('logo.png') } });
  });

  it.each(['photos/after-a-restart.png', 'photos/Фото 1 (2).png', '/photos/a.png', 'photos//a.png', 'https://old-server.com/photos/a.png'])('saves the new file %s, although this process did not issue its path', async (path) => {
    const { createRecord } = setup({ records: [VICTIM], visible: () => false });

    expect(await createRecord({ id: '1', path }, ADMIN_USER)).toEqual({ createdRecord: { id: '1', path } });
  });

  it('saves a file which another user has just uploaded into the same text', async () => {
    const { callEndpoint, createRecord } = setup();
    const path = await upload(callEndpoint, 'of-another-user', { ...ADMIN_USER, pk: 'user-2' });

    expect(await createRecord({ id: '1', path }, ADMIN_USER)).toEqual({ createdRecord: { id: '1', path } });
  });

  it('saves a public file of the same resource, e.g. the picture of a cloned article', async () => {
    const { createRecord, storageAdapter } = setup({ records: [VICTIM], visible: () => false });
    storageAdapter.objectCanBeAccesedPublicly.mockResolvedValue(true);

    expect(await createRecord({ id: '1', path: VICTIM.path }, ADMIN_USER)).toEqual({ createdRecord: { id: '1', path: VICTIM.path } });
  });

  it.each([VICTIM.path, async () => VICTIM.path])('saves the default file of the create form, which hidden records have too', async (suggestOnCreate) => {
    const { createRecord, resourceConfig } = setup({ records: [VICTIM], visible: () => false });
    resourceConfig.columns[1].suggestOnCreate = suggestOnCreate;

    expect(await createRecord({ id: '1', path: VICTIM.path }, ADMIN_USER)).toEqual({ createdRecord: { id: '1', path: VICTIM.path } });
  });

  it('array column: refuses the list when one of its new paths is of a hidden record', async () => {
    const { callEndpoint, editRecord } = setup({ isArray: true, records: [{ ...VICTIM, path: [VICTIM.path] }, { id: '1', path: ['photos/a.png'] }], visible: (r) => r.id !== 'hidden' });
    const path = await upload(callEndpoint, 'array-refused');

    expect(await editRecord('1', { path: ['photos/a.png', path, VICTIM.path] }, ADMIN_USER)).toEqual(REFUSED);
  });

  it('array column: saves the uploaded file next to the stored ones', async () => {
    // the stored path is kept even when the user has no access to it by itself
    const { callEndpoint, editRecord } = setup({ isArray: true, records: [{ id: '1', path: ['photos/a.png'] }], visible: () => false });
    const path = await upload(callEndpoint, 'array-saved');

    expect(await editRecord('1', { path: ['photos/a.png', path] }, ADMIN_USER)).toEqual({});
  });

  it('saves an uploaded file, also from a form which was open for hours or was refused at first', async () => {
    vi.useFakeTimers();
    const { callEndpoint, createRecord } = setup();
    const path = await upload(callEndpoint, 'long-form');

    vi.advanceTimersByTime(23 * HOUR);

    expect(await createRecord({ id: '1', path }, ADMIN_USER)).toEqual({ createdRecord: { id: '1', path } });
    expect(await createRecord({ id: '2', path }, ADMIN_USER)).toEqual({ createdRecord: { id: '2', path } });
  });

  it('saves a path of getUploadUrl, as custom create and edit components do', async () => {
    vi.useFakeTimers();
    const { plugin, createRecord } = setup();
    const { filePath: path } = await plugin.getUploadUrl({ filename: 'custom-component.png', contentType: 'image/png' });

    vi.advanceTimersByTime(23 * HOUR);

    expect(await createRecord({ id: '1', path }, ADMIN_USER)).toEqual({ createdRecord: { id: '1', path } });
  });

  it('saves a clone of a record the user can see', async () => {
    const { createRecord } = setup({ records: [{ id: '1', path: 'photos/a.png' }] });

    expect(await createRecord({ id: '2', path: 'photos/a.png' }, ADMIN_USER)).toEqual({ createdRecord: { id: '2', path: 'photos/a.png' } });
  });

  it('lets a user clear the file and edit other fields', async () => {
    const { editRecord } = setup({ records: [{ id: '1', path: 'photos/a.png' }], visible: () => false });

    expect(await editRecord('1', { title: 'b' }, ADMIN_USER)).toEqual({});
    expect(await editRecord('1', { path: null }, ADMIN_USER)).toEqual({});
  });

  it('does not limit system writes, which have no user', async () => {
    const { createRecord } = setup();

    expect(await createRecord({ id: '1', path: 'seed/default.png' })).toEqual({ createdRecord: { id: '1', path: 'seed/default.png' } });
  });

  it('does not limit a path set by a hook of the app', async () => {
    const setDefault = async ({ record }: any) => {
      record.path ??= 'seed/default.png';
      return { ok: true };
    };
    const { createRecord } = setup({ appBeforeSave: [setDefault] });

    expect(await createRecord({ id: '1' }, ADMIN_USER)).toEqual({ createdRecord: { id: '1', path: 'seed/default.png' } });
  });

  it('with the approval plugin checks the author of the change, not the reviewer', async () => {
    const requests: any[] = [];
    const APPROVING = { adminforth_plugin_crud_approve: { callingFromApprovalPlugin: true } };
    const requestApproval = async ({ record, extra }: any) => {
      if (extra === APPROVING) return { ok: true };
      requests.push(record);
      return { ok: false, error: 'Sent for approval' };
    };
    const { callEndpoint, createRecord } = setup({ appBeforeSave: [requestApproval], records: [VICTIM], visible: () => false });
    const path = await upload(callEndpoint, 'approval');

    expect(await createRecord({ id: '1', path: VICTIM.path }, ADMIN_USER)).toEqual(REFUSED);
    expect(await createRecord({ id: '1', path }, ADMIN_USER)).toEqual({ error: 'Sent for approval' });
    expect(requests).toEqual([{ id: '1', path }]);

    expect(await createRecord(requests[0], { ...ADMIN_USER, pk: 'reviewer' }, APPROVING)).toEqual({ createdRecord: { id: '1', path } });
  });

  it.each([ADMIN_USER, { isExternalUser: true, pk: null, dbUser: {}, username: 'empty' }])('the upload helpers save their own files for user $username', async (adminUser) => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));
    const { plugin, resource } = setup({ records: [{ id: '1', path: 'photos/old.png' }], visible: () => false });
    const buffer = Buffer.alloc(300);
    const name = (helper: string) => `${helper}-${adminUser.username}.png`;
    const saved = (id: string) => resource.records.findLast((r) => r.id === id).path;

    await plugin.uploadFromBufferToNewRecord({ filename: name('buffer-new'), contentType: 'image/png', buffer, adminUser });
    expect(saved('new')).toBe(`photos/${name('buffer-new')}`);

    await plugin.uploadFromBufferToExistingRecord({ recordId: '1', filename: name('buffer-edit'), contentType: 'image/png', buffer, adminUser });
    expect(saved('1')).toBe(`photos/${name('buffer-edit')}`);

    const { filePath: newPath } = await plugin.getUploadUrl({ filename: name('commit-new'), contentType: 'image/png' });
    await plugin.commitUrlToNewRecord({ filePath: newPath, adminUser });
    expect(saved('new')).toBe(newPath);

    const { filePath: editPath } = await plugin.getUploadUrl({ recordId: '1', filename: name('commit-edit'), contentType: 'image/png' });
    await plugin.commitUrlToUpdateExistingRecord({ recordId: '1', filePath: editPath, adminUser });
    expect(saved('1')).toBe(editPath);
  });
});
