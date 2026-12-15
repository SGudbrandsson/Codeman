/**
 * @fileoverview Tests for case-routes route handlers.
 *
 * Uses app.inject() — no real HTTP ports needed.
 * Port: N/A (app.inject doesn't open ports)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRouteTestHarness, type RouteTestHarness } from './_route-test-utils.js';
import { registerCaseRoutes, resolveDefaultProjectParent } from '../../src/web/routes/case-routes.js';
import { SettingsUpdateSchema, CreateCaseSchema } from '../../src/web/schemas.js';

// Mock filesystem modules
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: vi.fn(() => false),
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn(),
    readdirSync: vi.fn(() => []),
    rmSync: vi.fn(),
    statSync: vi.fn(() => ({ isDirectory: () => false })),
  };
});

vi.mock('node:fs/promises', () => ({
  default: {
    readdir: vi.fn(async () => []),
    readFile: vi.fn(async () => {
      const err = new Error('ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }),
    writeFile: vi.fn(async () => {}),
    realpath: vi.fn(async (p: string) => p),
    stat: vi.fn(async () => ({ isDirectory: () => true })),
    access: vi.fn(async () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }),
  },
}));

vi.mock('../../src/templates/claude-md.js', () => ({
  generateClaudeMd: vi.fn(() => '# CLAUDE.md\nGenerated content'),
}));

vi.mock('../../src/hooks-config.js', () => ({
  writeHooksConfig: vi.fn(async () => {}),
}));

// Import mocked modules for test control
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';

const mockedExistsSync = vi.mocked(existsSync);
const mockedMkdirSync = vi.mocked(mkdirSync);
const mockedReaddirSync = vi.mocked(readdirSync);
const mockedRmSync = vi.mocked(rmSync);
const mockedStatSync = vi.mocked(statSync);
const mockedReaddir = vi.mocked(fs.readdir);
const mockedReadFile = vi.mocked(fs.readFile);
const mockedWriteFile = vi.mocked(fs.writeFile);
const mockedRealpath = vi.mocked(fs.realpath);
const mockedStat = vi.mocked(fs.stat);
const mockedAccess = vi.mocked(fs.access);

describe('case-routes', () => {
  let harness: RouteTestHarness;

  beforeEach(async () => {
    harness = await createRouteTestHarness(registerCaseRoutes);
    vi.clearAllMocks();

    // Default: existsSync returns false, readFile throws ENOENT
    mockedExistsSync.mockReturnValue(false);
    mockedReadFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    mockedRealpath.mockImplementation((async (p: string) => p) as never);
    mockedStat.mockResolvedValue({ isDirectory: () => true } as never);
    mockedAccess.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
  });

  afterEach(async () => {
    await harness.app.close();
  });

  // ========== GET /api/cases ==========

  describe('GET /api/cases', () => {
    it('returns empty array when no cases exist', async () => {
      mockedReaddir.mockRejectedValue(new Error('ENOENT'));

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/cases',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body).toEqual([]);
    });

    it('returns cases from CASES_DIR', async () => {
      mockedReaddir.mockResolvedValue([
        { name: 'my-case', isDirectory: () => true },
        { name: 'other-case', isDirectory: () => true },
        { name: 'readme.txt', isDirectory: () => false },
      ] as never);
      // No CLAUDE.md exists
      mockedExistsSync.mockReturnValue(false);

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/cases',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body).toHaveLength(2);
      expect(body[0].name).toBe('my-case');
      expect(body[1].name).toBe('other-case');
      expect(body[0].hasClaudeMd).toBe(false);
    });

    it('includes hasClaudeMd flag', async () => {
      mockedReaddir.mockResolvedValue([{ name: 'case-with-md', isDirectory: () => true }] as never);
      mockedExistsSync.mockReturnValue(true);

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/cases',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body[0].hasClaudeMd).toBe(true);
    });

    it('includes linked cases from linked-cases.json', async () => {
      // CASES_DIR readdir returns one case
      mockedReaddir.mockResolvedValue([{ name: 'regular-case', isDirectory: () => true }] as never);
      // linked-cases.json returns linked project; other readFile calls throw ENOENT
      mockedReadFile.mockImplementation(async (filePath: string) => {
        if (typeof filePath === 'string' && filePath.includes('linked-cases.json')) {
          return JSON.stringify({ 'linked-project': '/home/user/projects/linked' });
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      // existsSync: path exists for linked case, CLAUDE.md check
      mockedExistsSync.mockImplementation((p) => {
        if (typeof p === 'string' && p.includes('linked')) return true;
        return false;
      });

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/cases',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      // Should have both regular and linked cases
      expect(body.length).toBeGreaterThanOrEqual(1);
      // The linked case should have linked: true
      const linkedCase = body.find((c: { name: string }) => c.name === 'linked-project');
      expect(linkedCase).toBeDefined();
      expect(linkedCase.linked).toBe(true);
    });

    it('linked case overrides native case with same name', async () => {
      // CASES_DIR has a native "Codeman" case
      mockedReaddir.mockResolvedValue([{ name: 'Codeman', isDirectory: () => true }] as never);
      // linked-cases.json also has "Codeman" pointing to a different path
      mockedReadFile.mockImplementation(async (filePath: string) => {
        if (typeof filePath === 'string' && filePath.includes('linked-cases.json')) {
          return JSON.stringify({ Codeman: '/home/user/sources/Codeman' });
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      // existsSync: linked path exists, CLAUDE.md checks
      mockedExistsSync.mockImplementation((p) => {
        if (typeof p === 'string' && p.includes('/home/user/sources/Codeman')) return true;
        return false;
      });

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/cases',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      // Should have exactly one "Codeman" entry (linked overrides native)
      const codemanCases = body.filter((c: { name: string }) => c.name === 'Codeman');
      expect(codemanCases).toHaveLength(1);
      expect(codemanCases[0].path).toBe('/home/user/sources/Codeman');
      expect(codemanCases[0].linked).toBe(true);
    });
  });

  // ========== POST /api/cases ==========

  describe('POST /api/cases', () => {
    it('rejects invalid case name', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases',
        payload: { name: 'invalid case name!!' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    it('rejects missing name', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases',
        payload: {},
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    it('rejects path traversal in name', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases',
        payload: { name: '../etc' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    it('rejects duplicate case name', async () => {
      mockedExistsSync.mockReturnValue(true);

      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases',
        payload: { name: 'existing-case' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
      expect(body.error).toContain('already exists');
    });

    it('creates case directory with CLAUDE.md and hooks config', async () => {
      mockedExistsSync.mockReturnValue(false);

      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases',
        payload: { name: 'new-case', description: 'A new test case' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.case.name).toBe('new-case');
      expect(body.data.case.path).toContain('new-case');

      // Verify directory creation
      expect(mockedMkdirSync).toHaveBeenCalled();

      // Verify broadcast
      expect(harness.ctx.broadcast).toHaveBeenCalledWith('case:created', expect.objectContaining({ name: 'new-case' }));
    });

    it('creates case at customPath when path does not exist', async () => {
      mockedExistsSync.mockReturnValue(false);
      mockedReadFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases',
        payload: { name: 'custom-case', customPath: '/home/user/projects/custom-case' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.case.name).toBe('custom-case');
      expect(body.data.case.path).toBe('/home/user/projects/custom-case');

      // Should create directory at the custom path (no src/ subdir)
      expect(mockedMkdirSync).toHaveBeenCalledWith('/home/user/projects/custom-case', { recursive: true });

      // Should broadcast case:created
      expect(harness.ctx.broadcast).toHaveBeenCalledWith(
        'case:created',
        expect.objectContaining({ name: 'custom-case' })
      );
    });

    it('rejects customPath when the fully-resolved path (parent + name) already exists', async () => {
      // customPath is an existing directory (becomes parent), but parent/name also already exists
      mockedExistsSync.mockImplementation((p) => {
        // Both /home/user/projects (parent) and /home/user/projects/custom-case (resolved) exist
        return p === '/home/user/projects' || p === '/home/user/projects/custom-case';
      });
      mockedStatSync.mockReturnValue({ isDirectory: () => true } as ReturnType<typeof statSync>);

      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases',
        payload: { name: 'custom-case', customPath: '/home/user/projects' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
      expect(body.error).toContain('already exists');
    });

    it('treats existing directory customPath as parent and creates project inside it', async () => {
      // customPath exists and is a directory → resolve to parent/name
      mockedExistsSync.mockImplementation((p) => p === '/home/user/projects');
      mockedStatSync.mockReturnValue({ isDirectory: () => true } as ReturnType<typeof statSync>);
      mockedReadFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases',
        payload: { name: 'custom-case', customPath: '/home/user/projects' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.case.path).toBe('/home/user/projects/custom-case');
      expect(mockedMkdirSync).toHaveBeenCalledWith('/home/user/projects/custom-case', { recursive: true });
    });

    it('rejects customPath with relative path', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases',
        payload: { name: 'custom-case', customPath: 'relative/path/project' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    it('rejects customPath containing path traversal', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases',
        payload: { name: 'custom-case', customPath: '/home/user/../../../etc/passwd' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    it('rejects customPath containing shell metacharacters', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases',
        payload: { name: 'custom-case', customPath: '/home/user/projects/$(evil)' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    it('expands tilde-prefixed customPath (~/sources) to absolute path and accepts it', async () => {
      // customPath does not exist — treat as exact target (no parent-dir logic)
      mockedExistsSync.mockReturnValue(false);
      mockedReadFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases',
        payload: { name: 'tilde-case', customPath: '~/my-new-dir' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      // Schema expands ~/my-new-dir to an absolute path — validation succeeds
      expect(body.success).toBe(true);
      // The returned path must be absolute (tilde was expanded) and end with the expanded dir name
      expect(body.data.case.path).toMatch(/^\/.*my-new-dir$/);
    });

    it('expands bare tilde customPath (~) to homedir and accepts it', async () => {
      // customPath does not exist — treat as exact target (no parent-dir logic)
      mockedExistsSync.mockReturnValue(false);
      mockedReadFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases',
        payload: { name: 'tilde-bare-case', customPath: '~' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      // Schema expands ~ to homedir() — validation succeeds and path is absolute
      expect(body.success).toBe(true);
      expect(body.data.case.path).toMatch(/^\//);
    });

    it('rejects customPath with traversal after tilde expansion (~/../../etc/passwd)', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases',
        payload: { name: 'traversal-case', customPath: '~/../../etc/passwd' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      // After tilde expansion the path contains '..' — isValidWorkingDir rejects it
      expect(body.success).toBe(false);
    });
  });

  // ========== DELETE /api/cases/:name ==========

  describe('DELETE /api/cases/:name', () => {
    it('mode=untrack on a linked case removes entry and broadcasts case:deleted', async () => {
      mockedReadFile.mockResolvedValue(JSON.stringify({ 'my-project': '/home/user/projects/my-project' }) as never);
      mockedExistsSync.mockReturnValue(false); // native path does not exist

      const res = await harness.app.inject({
        method: 'DELETE',
        url: '/api/cases/my-project?mode=untrack',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.name).toBe('my-project');
      expect(harness.ctx.broadcast).toHaveBeenCalledWith(
        'case:deleted',
        expect.objectContaining({ name: 'my-project', mode: 'untrack' })
      );
    });

    it('mode=untrack on a native case returns error', async () => {
      // Not in linked-cases.json
      mockedReadFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      // Exists natively
      mockedExistsSync.mockReturnValue(true);

      const res = await harness.app.inject({
        method: 'DELETE',
        url: '/api/cases/native-project?mode=untrack',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
      expect(body.error).toContain('mode=delete');
      expect(body.error).toContain('local project');
    });

    it('mode=delete on a linked case calls rmSync on the linked path and broadcasts case:deleted', async () => {
      mockedReadFile.mockResolvedValue(JSON.stringify({ 'linked-proj': '/home/user/projects/linked-proj' }) as never);
      mockedExistsSync.mockReturnValue(false); // not in CASES_DIR

      const res = await harness.app.inject({
        method: 'DELETE',
        url: '/api/cases/linked-proj?mode=delete',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(mockedRmSync).toHaveBeenCalledWith(
        '/home/user/projects/linked-proj',
        expect.objectContaining({ recursive: true })
      );
      expect(harness.ctx.broadcast).toHaveBeenCalledWith(
        'case:deleted',
        expect.objectContaining({ name: 'linked-proj', mode: 'delete' })
      );
    });

    it('mode=delete on a native case calls rmSync on the CASES_DIR path and broadcasts case:deleted', async () => {
      // Not in linked-cases.json
      mockedReadFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      // Exists natively
      mockedExistsSync.mockReturnValue(true);

      const res = await harness.app.inject({
        method: 'DELETE',
        url: '/api/cases/native-proj?mode=delete',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(mockedRmSync).toHaveBeenCalled();
      const rmCall = mockedRmSync.mock.calls[0][0] as string;
      expect(rmCall).toContain('native-proj');
      expect(harness.ctx.broadcast).toHaveBeenCalledWith(
        'case:deleted',
        expect.objectContaining({ name: 'native-proj', mode: 'delete' })
      );
    });

    it('returns NOT_FOUND when case is neither linked nor native', async () => {
      mockedReadFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      mockedExistsSync.mockReturnValue(false);

      const res = await harness.app.inject({
        method: 'DELETE',
        url: '/api/cases/nonexistent',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
      expect(body.error).toContain('not found');
      expect(body.error).toContain('Project');
    });

    it('returns INVALID_INPUT for an invalid mode value', async () => {
      const res = await harness.app.inject({
        method: 'DELETE',
        url: '/api/cases/some-project?mode=obliterate',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
      expect(body.error).toContain('mode');
    });

    it('returns INVALID_INPUT for path traversal in case name', async () => {
      const res = await harness.app.inject({
        method: 'DELETE',
        url: '/api/cases/..%2F..%2Fetc',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    it('returns OPERATION_FAILED when rmSync throws', async () => {
      mockedReadFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      mockedExistsSync.mockReturnValue(true);
      mockedRmSync.mockImplementation(() => {
        throw new Error('Permission denied');
      });

      const res = await harness.app.inject({
        method: 'DELETE',
        url: '/api/cases/locked-proj?mode=delete',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
      expect(body.error).toContain('Permission denied');
    });
  });

  // ========== POST /api/cases/link ==========

  describe('POST /api/cases/link', () => {
    it('rejects invalid request body', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases/link',
        payload: { name: 'bad name!' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    it('rejects missing fields', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases/link',
        payload: {},
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    it('returns not found when folder does not exist', async () => {
      mockedExistsSync.mockReturnValue(false);

      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases/link',
        payload: { name: 'my-project', path: '/nonexistent/path' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
      expect(body.error).toContain('not found');
    });

    it('rejects when case name already exists in CASES_DIR', async () => {
      // First call (expandedPath check) returns true, second (casePath check) also returns true
      mockedExistsSync.mockReturnValue(true);

      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases/link',
        payload: { name: 'existing-case', path: '/home/user/project' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
      expect(body.error).toContain('already exists');
    });

    it('links folder successfully', async () => {
      // expandedPath exists (first call), casePath does not (second call)
      let callIdx = 0;
      mockedExistsSync.mockImplementation(() => {
        callIdx++;
        return callIdx === 1; // first: folder exists, second: case dir doesn't
      });
      // linked-cases.json doesn't exist yet
      mockedReadFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases/link',
        payload: { name: 'linked-project', path: '/home/user/project' },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.case.name).toBe('linked-project');
      expect(harness.ctx.broadcast).toHaveBeenCalledWith(
        'case:linked',
        expect.objectContaining({ name: 'linked-project' })
      );
    });
  });

  // ========== GET /api/cases/:name ==========

  describe('GET /api/cases/:name', () => {
    it('returns linked case info', async () => {
      mockedReadFile.mockResolvedValue(JSON.stringify({ 'my-case': '/home/user/my-case' }) as never);
      mockedExistsSync.mockReturnValue(true);

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/cases/my-case',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.name).toBe('my-case');
      expect(body.linked).toBe(true);
    });

    it('returns CASES_DIR case when no linked case found', async () => {
      // linked-cases.json read fails
      mockedReadFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      // case dir exists
      mockedExistsSync.mockReturnValue(true);

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/cases/regular-case',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.name).toBe('regular-case');
    });

    it('returns correct path for linked case with object-format entry', async () => {
      mockedReadFile.mockResolvedValue(
        JSON.stringify({
          'my-project': { path: '/home/user/projects/my-project', orchestrationEnabled: true },
        }) as never
      );
      mockedExistsSync.mockReturnValue(true);

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/cases/my-project',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.name).toBe('my-project');
      expect(body.path).toBe('/home/user/projects/my-project');
      expect(body.linked).toBe(true);
    });

    it('returns error when case not found anywhere', async () => {
      mockedReadFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      mockedExistsSync.mockReturnValue(false);

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/cases/nonexistent',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
      expect(body.error).toContain('not found');
    });
  });

  // ========== GET /api/cases/:name/fix-plan ==========

  describe('GET /api/cases/:name/fix-plan', () => {
    it('returns exists=false when no fix plan file', async () => {
      mockedReadFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      mockedExistsSync.mockReturnValue(false);

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/cases/my-case/fix-plan',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.exists).toBe(false);
      expect(body.content).toBeNull();
      expect(body.todos).toEqual([]);
    });

    it('parses fix plan with todos and stats', async () => {
      const fixPlanContent = [
        '# Fix Plan',
        '## High Priority',
        '- [ ] Fix critical bug',
        '- [-] Working on auth',
        '- [x] Setup database',
        '## Standard',
        '- [ ] Add logging',
        '## Completed',
        '- [x] Initial setup',
      ].join('\n');

      mockedReadFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      mockedExistsSync.mockImplementation((p: string) => {
        if (typeof p === 'string' && p.includes('fix_plan')) return true;
        return false;
      });

      // Override readFile for the fix plan read
      mockedReadFile.mockImplementation(async (p: string) => {
        if (typeof p === 'string' && p.includes('fix_plan')) {
          return fixPlanContent as never;
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/cases/my-case/fix-plan',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.exists).toBe(true);
      expect(body.todos.length).toBeGreaterThan(0);
      expect(body.stats.total).toBeGreaterThan(0);
    });
  });

  // ========== GET /api/cases/:caseName/ralph-wizard/files ==========

  describe('GET /api/cases/:caseName/ralph-wizard/files', () => {
    it('returns error when wizard directory not found', async () => {
      mockedExistsSync.mockReturnValue(false);

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/cases/my-case/ralph-wizard/files',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
      expect(body.error).toContain('not found');
    });

    it('rejects path traversal in case name', async () => {
      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/cases/..%2F..%2Fetc/ralph-wizard/files',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    it('returns wizard files when directory exists', async () => {
      mockedExistsSync.mockImplementation((p: string) => {
        if (typeof p === 'string' && p.includes('ralph-wizard')) return true;
        if (typeof p === 'string' && p.includes('prompt.md')) return true;
        if (typeof p === 'string' && p.includes('result.json')) return true;
        return false;
      });
      mockedReaddirSync.mockReturnValue([
        { name: 'research', isDirectory: () => true },
        { name: 'planner', isDirectory: () => true },
      ] as never);

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/cases/my-case/ralph-wizard/files',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.files).toHaveLength(2);
      expect(body.data.files[0].agentType).toBe('research');
    });
  });

  // ========== GET /api/cases/:caseName/ralph-wizard/file/:filePath ==========

  describe('GET /api/cases/:caseName/ralph-wizard/file/:filePath', () => {
    it('returns error for missing file', async () => {
      mockedExistsSync.mockReturnValue(false);
      mockedReadFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/cases/my-case/ralph-wizard/file/research%2Fprompt.md',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
    });

    it('returns markdown file content', async () => {
      mockedExistsSync.mockReturnValue(false);
      mockedReadFile.mockResolvedValue('# Research Prompt\nContent here' as never);

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/cases/my-case/ralph-wizard/file/research%2Fprompt.md',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.content).toContain('Research Prompt');
      expect(body.data.isJson).toBe(false);
    });

    it('parses JSON file content', async () => {
      mockedExistsSync.mockReturnValue(false);
      const jsonContent = JSON.stringify({ plan: 'test plan', steps: [1, 2, 3] });
      mockedReadFile.mockResolvedValue(jsonContent as never);

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/cases/my-case/ralph-wizard/file/planner%2Fresult.json',
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.isJson).toBe(true);
      expect(body.data.parsed.plan).toBe('test plan');
    });

    it('sets no-cache headers', async () => {
      mockedExistsSync.mockReturnValue(false);
      mockedReadFile.mockResolvedValue('content' as never);

      const res = await harness.app.inject({
        method: 'GET',
        url: '/api/cases/my-case/ralph-wizard/file/research%2Fprompt.md',
      });
      expect(res.headers['cache-control']).toContain('no-store');
    });
  });

  // ========== Project picker additions ==========

  describe('GET /api/cases ordering', () => {
    it('returns native and linked cases sorted case-insensitively by name', async () => {
      mockedReaddir.mockResolvedValue([
        { name: 'zeta', isDirectory: () => true },
        { name: 'Alpha', isDirectory: () => true },
      ] as never);
      mockedReadFile.mockImplementation((async (filePath: string) => {
        if (filePath.includes('linked-cases.json')) return JSON.stringify({ beta: '/home/user/sources/beta' });
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }) as never);
      mockedExistsSync.mockImplementation((p) => String(p) === '/home/user/sources/beta');

      const res = await harness.app.inject({ method: 'GET', url: '/api/cases' });
      const body = JSON.parse(res.body);
      expect(body.map((c: { name: string }) => c.name)).toEqual(['Alpha', 'beta', 'zeta']);
    });
  });

  describe('POST /api/cases with parentDir', () => {
    it('creates <parentDir>/<name> and registers it as linked', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases',
        payload: { name: 'newproj', parentDir: '/home/user/sources' },
      });
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.case.path).toBe('/home/user/sources/newproj');
      expect(mockedMkdirSync).toHaveBeenCalledWith('/home/user/sources/newproj', { recursive: true });
      const linkedWrite = mockedWriteFile.mock.calls.find((c) => String(c[0]).includes('linked-cases.json'));
      expect(JSON.parse(String(linkedWrite?.[1]))).toEqual({ newproj: '/home/user/sources/newproj' });
    });

    it('returns ALREADY_EXISTS with the folder path when the target exists', async () => {
      mockedExistsSync.mockImplementation((p) => String(p) === '/home/user/sources/dup');
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases',
        payload: { name: 'dup', parentDir: '/home/user/sources' },
      });
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
      expect(body.errorCode).toBe('ALREADY_EXISTS');
      expect(body.error).toBe('Folder already exists: /home/user/sources/dup');
      expect(mockedMkdirSync).not.toHaveBeenCalled();
    });

    it('returns ALREADY_EXISTS when a native case with the same name exists (no overwrite)', async () => {
      mockedExistsSync.mockImplementation((p) => /codeman-cases\/api$/.test(String(p)));
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases',
        payload: { name: 'api', parentDir: '/home/user/sources' },
      });
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
      expect(body.errorCode).toBe('ALREADY_EXISTS');
      expect(body.error).toBe('A project named "api" already exists');
      expect(mockedMkdirSync).not.toHaveBeenCalled();
      expect(mockedWriteFile.mock.calls.some((c) => String(c[0]).includes('linked-cases.json'))).toBe(false);
    });

    it('returns ALREADY_EXISTS when the name is already linked elsewhere (no overwrite)', async () => {
      mockedReadFile.mockImplementation((async (p: string) => {
        if (String(p).includes('linked-cases.json')) {
          return JSON.stringify({ api: { path: '/home/user/work/api', orchestrationEnabled: true } });
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }) as never);
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases',
        payload: { name: 'api', parentDir: '/home/user/sources' },
      });
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
      expect(body.errorCode).toBe('ALREADY_EXISTS');
      expect(body.error).toBe('A project named "api" already exists');
      expect(mockedMkdirSync).not.toHaveBeenCalled();
      expect(mockedWriteFile.mock.calls.some((c) => String(c[0]).includes('linked-cases.json'))).toBe(false);
    });

    it('rejects parentDir combined with customPath', async () => {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/api/cases',
        payload: { name: 'x', parentDir: '/home/user/sources', customPath: '/home/user/other' },
      });
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
      expect(body.errorCode).toBe('INVALID_INPUT');
    });
  });

  describe('GET /api/fs/dirs', () => {
    it('lists only directories, sorted, hiding dot-dirs by default', async () => {
      mockedReaddir.mockResolvedValue([
        { name: 'zed', isDirectory: () => true, isSymbolicLink: () => false },
        { name: '.hidden', isDirectory: () => true, isSymbolicLink: () => false },
        { name: 'file.txt', isDirectory: () => false, isSymbolicLink: () => false },
        { name: 'Apple', isDirectory: () => true, isSymbolicLink: () => false },
      ] as never);
      mockedAccess.mockImplementation((async (p: string) => {
        if (p === '/srv/work/zed/.git') return;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }) as never);

      const res = await harness.app.inject({ method: 'GET', url: '/api/fs/dirs?path=/srv/work' });
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.path).toBe('/srv/work');
      expect(body.data.parent).toBe('/srv');
      expect(body.data.entries).toEqual([
        { name: 'Apple', path: '/srv/work/Apple', isGitRepo: false },
        { name: 'zed', path: '/srv/work/zed', isGitRepo: true },
      ]);
    });

    it('includes dot-dirs when showHidden=true', async () => {
      mockedReaddir.mockResolvedValue([
        { name: '.config', isDirectory: () => true, isSymbolicLink: () => false },
      ] as never);
      const res = await harness.app.inject({ method: 'GET', url: '/api/fs/dirs?path=/srv&showHidden=true' });
      const body = JSON.parse(res.body);
      expect(body.data.entries.map((e: { name: string }) => e.name)).toEqual(['.config']);
    });

    it('caps at 1000 entries and only runs fs checks for the returned slice', async () => {
      const dirents = Array.from({ length: 5000 }, (_, i) => ({
        name: `d${String(i).padStart(4, '0')}`,
        isDirectory: () => true,
        isSymbolicLink: () => false,
      }));
      mockedReaddir.mockResolvedValue(dirents.reverse() as never);
      const res = await harness.app.inject({ method: 'GET', url: '/api/fs/dirs?path=/srv/big' });
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.truncated).toBe(true);
      expect(body.data.entries).toHaveLength(1000);
      expect(body.data.entries[0].name).toBe('d0000');
      expect(body.data.entries[999].name).toBe('d0999');
      expect(mockedAccess.mock.calls.length).toBeLessThanOrEqual(1000);
    });

    it('returns parent null at the filesystem root', async () => {
      mockedReaddir.mockResolvedValue([] as never);
      const res = await harness.app.inject({ method: 'GET', url: '/api/fs/dirs?path=/' });
      expect(JSON.parse(res.body).data.parent).toBeNull();
    });

    it('returns NOT_FOUND for a missing folder', async () => {
      mockedRealpath.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      const res = await harness.app.inject({ method: 'GET', url: '/api/fs/dirs?path=/nope' });
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
      expect(body.errorCode).toBe('NOT_FOUND');
    });

    it('reports permission errors', async () => {
      mockedReaddir.mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
      const res = await harness.app.inject({ method: 'GET', url: '/api/fs/dirs?path=/root' });
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
      expect(body.error).toBe('Permission denied: /root');
    });

    it('rejects relative paths and shell metacharacters', async () => {
      for (const bad of ['relative/dir', '/tmp/$(whoami)', '/tmp/../etc']) {
        const res = await harness.app.inject({
          method: 'GET',
          url: '/api/fs/dirs?path=' + encodeURIComponent(bad),
        });
        expect(JSON.parse(res.body).errorCode).toBe('INVALID_INPUT');
      }
    });

    it('rejects a path that is not a directory', async () => {
      mockedStat.mockResolvedValue({ isDirectory: () => false } as never);
      const res = await harness.app.inject({ method: 'GET', url: '/api/fs/dirs?path=/etc/hosts' });
      expect(JSON.parse(res.body).errorCode).toBe('INVALID_INPUT');
    });

    it('lists the default project parent when no path is given', async () => {
      mockedReadFile.mockImplementation((async (filePath: string) => {
        if (filePath.endsWith('settings.json')) return JSON.stringify({ defaultProjectParent: '/srv/projects' });
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }) as never);
      mockedReaddir.mockResolvedValue([] as never);
      const res = await harness.app.inject({ method: 'GET', url: '/api/fs/dirs' });
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.path).toBe('/srv/projects');
      expect(mockedReaddir).toHaveBeenCalledWith('/srv/projects', expect.anything());
    });

    it('expands a leading ~/ to the home directory', async () => {
      mockedReaddir.mockResolvedValue([] as never);
      const res = await harness.app.inject({ method: 'GET', url: '/api/fs/dirs?path=' + encodeURIComponent('~/x') });
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.path).toBe(`${homedir()}/x`);
      expect(mockedRealpath).toHaveBeenCalledWith(`${homedir()}/x`);
    });
  });

  describe('resolveDefaultProjectParent', () => {
    const base = { casesDir: '/home/u/codeman-cases', home: '/home/u' };

    it('prefers an existing setting (tilde expanded)', async () => {
      const r = await resolveDefaultProjectParent({
        ...base,
        settingParent: '~/code',
        linkedPaths: ['/home/u/sources/a'],
        isDir: async () => true,
      });
      expect(r).toEqual({ path: '/home/u/code', source: 'setting' });
    });

    it('derives the most common parent of linked projects, ignoring casesDir and missing paths', async () => {
      const existing = new Set(['/home/u/sources/a', '/home/u/sources/b', '/home/u/other/c']);
      const r = await resolveDefaultProjectParent({
        ...base,
        settingParent: '/does/not/exist',
        linkedPaths: [
          '/home/u/sources/a',
          '/home/u/sources/b',
          '/home/u/other/c',
          '/home/u/codeman-cases/x',
          '/home/u/codeman-cases/y',
          '/home/u/gone/d',
          '/home/u/gone/e',
          '/home/u/gone/f',
        ],
        isDir: async (p) => existing.has(p) || p.startsWith('/home/u/codeman-cases/'),
      });
      expect(r).toEqual({ path: '/home/u/sources', source: 'derived' });
    });

    it('falls back to ~/sources, then casesDir', async () => {
      const withSources = await resolveDefaultProjectParent({
        ...base,
        linkedPaths: [],
        isDir: async (p) => p === '/home/u/sources',
      });
      expect(withSources).toEqual({ path: '/home/u/sources', source: 'fallback' });

      const none = await resolveDefaultProjectParent({ ...base, linkedPaths: [], isDir: async () => false });
      expect(none).toEqual({ path: '/home/u/codeman-cases', source: 'cases-dir' });
    });
  });

  describe('GET /api/fs/project-parent', () => {
    it('returns the configured setting when it is an existing directory', async () => {
      mockedReadFile.mockImplementation((async (filePath: string) => {
        if (filePath.endsWith('settings.json')) return JSON.stringify({ defaultProjectParent: '/srv/projects' });
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }) as never);
      const res = await harness.app.inject({ method: 'GET', url: '/api/fs/project-parent' });
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.path).toBe('/srv/projects');
      expect(body.data.source).toBe('setting');
      expect(typeof body.data.home).toBe('string');
    });

    it('derives the parent from linked-cases.json when no setting is configured', async () => {
      mockedReadFile.mockImplementation((async (filePath: string) => {
        if (filePath.endsWith('linked-cases.json')) {
          return JSON.stringify({ a: '/srv/code/a', b: { path: '/srv/code/b' }, c: '/opt/c' });
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }) as never);
      const res = await harness.app.inject({ method: 'GET', url: '/api/fs/project-parent' });
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data).toEqual({ path: '/srv/code', source: 'derived', home: homedir() });
    });
  });
});

describe('project picker schemas', () => {
  it('SettingsUpdateSchema accepts defaultProjectParent', () => {
    expect(SettingsUpdateSchema.safeParse({ defaultProjectParent: '~/sources' }).success).toBe(true);
    expect(SettingsUpdateSchema.safeParse({ defaultProjectParent: '' }).success).toBe(true);
  });

  it('CreateCaseSchema expands a tilde parentDir and rejects unsafe ones', () => {
    const ok = CreateCaseSchema.safeParse({ name: 'p', parentDir: '~/sources' });
    expect(ok.success).toBe(true);
    expect(ok.success && ok.data.parentDir?.startsWith('/')).toBe(true);
    expect(CreateCaseSchema.safeParse({ name: 'p', parentDir: '/tmp/$(id)' }).success).toBe(false);
  });
});
