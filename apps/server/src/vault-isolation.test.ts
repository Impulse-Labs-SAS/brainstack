// Two users in one database, and what each of them can see.
//
// This is the suite that matters most for sharing: isolation here is the only
// thing between "Frodo's folder" and "everything Frodo wrote". It asserts the
// negative cases — that a listing, a tree, a search and a graph all stop at the
// owner's boundary — because those are the ones that fail quietly.

import { pgSchema } from '@brainstack/core/pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import pino from 'pino';

import { listBacklinksSafely } from './lib/backlinks.js';
import { CrossOwnerReader } from './services/CrossOwnerReader.js';
import { NoteService } from './services/NoteService.js';
import { SearchService } from './services/SearchService.js';
import { SharingService } from './services/SharingService.js';
import { createTestDatabase, type TestDatabase } from './services/testDb.js';
import type { User } from './services/AuthService.js';
import { buildContext } from './trpc/context.js';
import { appRouter } from './trpc/router.js';
import { buildServices } from './wiring.js';

const { users } = pgSchema;


let database: TestDatabase;
let notes: NoteService;
let search: SearchService;
let sharing: SharingService;
let crossOwner: CrossOwnerReader;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.close();
});

beforeEach(async () => {
  await database.reset();

  for (const [id, email] of [
    ['alice', 'alice@brain.test'],
    ['bob', 'bob@brain.test'],
  ] as const) {
    await database.db.insert(users).values({ id, email, createdAt: Date.now(), updatedAt: 0 });
  }

  notes = new NoteService({ db: database.db });
  search = new SearchService({ db: database.db });
  sharing = new SharingService({ db: database.db });
  crossOwner = new CrossOwnerReader({ db: database.db, sharing });
});

describe('multi-user isolation', () => {
  beforeEach(async () => {
    await notes.create('alice', 'Proyectos/erebor.md', '# Erebor\n\npresupuesto de alice');
    await notes.create('alice', 'Privado/diario.md', '# Diario\n\nsecreto de alice');
    await notes.create('bob', 'Proyectos/otro.md', '# Otro\n\npresupuesto de bob');
  });

  it('list only returns the caller’s own notes', async () => {
    const mine = await notes.list('alice');
    const paths = mine.map((n) => n.path).sort();

    expect(paths).toEqual(['Privado/diario.md', 'Proyectos/erebor.md']);
    // Same logical path as alice's, different owner: it must not appear.
    expect(paths).not.toContain('Proyectos/otro.md');
  });

  it('the same logical path can belong to both users at once', async () => {
    await notes.create('bob', 'Privado/diario.md', '# Diario\n\nsecreto de bob');

    expect((await notes.get('alice', 'Privado/diario.md')).body).toContain('alice');
    expect((await notes.get('bob', 'Privado/diario.md')).body).toContain('bob');
  });

  it('the tree stops at the owner boundary', async () => {
    const tree = await notes.listTree('alice');
    const serialised = JSON.stringify(tree);

    expect((tree.children ?? []).map((c) => c.name).sort()).toEqual(['Privado', 'Proyectos']);
    expect(serialised).not.toContain('otro.md');
    // No owner prefix leaks into what the caller sees.
    expect(serialised).not.toContain('alice/');
  });

  it('search does not cross owners by default', async () => {
    const hits = await search.search('alice', 'presupuesto');

    expect(hits).toHaveLength(1);
    expect(hits[0]?.path).toBe('Proyectos/erebor.md');
    expect(hits[0]?.ownerId).toBe('alice');
  });

  it('the graph only contains the caller’s notes', async () => {
    const { nodes } = await notes.graph('alice');
    expect(nodes.every((n) => n.ownerId === 'alice')).toBe(true);
    expect(nodes).toHaveLength(2);
  });

  it('every note is written with its owner recorded', async () => {
    const mine = await notes.list('alice');
    expect(mine).toHaveLength(2);

    const { nodes } = await notes.graph('alice');
    expect(nodes.map((n) => n.ownerId)).toEqual(['alice', 'alice']);
  });
});

describe('multi-user with a shared folder', () => {
  beforeEach(async () => {
    await notes.create('alice', 'Proyectos/erebor.md', '# Erebor\n\npresupuesto compartido');
    await notes.create('alice', 'Privado/diario.md', '# Diario\n\npresupuesto privado');
    await sharing.grant({
      ownerId: 'alice',
      sharedWithUserId: 'bob',
      folderPath: 'Proyectos',
      grantedBy: 'alice',
      accepted: true,
    });
  });

  it('search with the shared scope reaches the folder and stops there', async () => {
    const scopes = (await sharing.listSharedRoots('bob')).map((r) => ({
      ownerId: r.ownerId,
      folderPath: r.folderPath,
    }));

    const hits = await search.search('bob', 'presupuesto', {
      includeMine: true,
      sharedScopes: scopes,
    });

    expect(hits.map((h) => h.path)).toEqual(['Proyectos/erebor.md']);
    expect(hits[0]?.ownerId).toBe('alice');
    // The private note matches the query and must still not surface.
    expect(JSON.stringify(hits)).not.toContain('diario');
  });

  it('search returns the caller’s own hits however many better ones other vaults hold', async () => {
    for (let i = 0; i < 12; i++) {
      await notes.create('alice', `Privado/ruido-${i}.md`, '# Ruido\n\nlentejas lentejas lentejas');
    }
    await notes.create('bob', 'Cocina/guiso.md', '# Guiso\n\nun guiso con lentejas');

    const hits = await search.search('bob', 'lentejas', { limit: 3 });
    expect(hits.map((h) => h.path)).toEqual(['Cocina/guiso.md']);
  });

  it('search with only shared scopes skips the caller’s own vault', async () => {
    await notes.create('bob', 'Cocina/presupuesto.md', '# Mio\n\npresupuesto de bob');
    const scopes = (await sharing.listSharedRoots('bob')).map((r) => ({
      ownerId: r.ownerId,
      folderPath: r.folderPath,
    }));

    const hits = await search.search('bob', 'presupuesto', {
      includeMine: false,
      sharedScopes: scopes,
    });
    expect(hits.map((h) => h.path)).toEqual(['Proyectos/erebor.md']);
    expect(await search.search('bob', 'presupuesto', { includeMine: false })).toEqual([]);
  });

  it('search without the shared scope finds nothing of alice’s', async () => {
    const hits = await search.search('bob', 'presupuesto');
    expect(hits).toEqual([]);
  });

  it('bob can read a shared note and not a private one', async () => {
    const note = await crossOwner.getNote('bob', 'alice', 'Proyectos/erebor.md');
    expect(note.body).toContain('compartido');

    await expect(
      crossOwner.getNote('bob', 'alice', 'Privado/diario.md'),
    ).rejects.toThrow(expect.objectContaining({ code: 'FORBIDDEN' }));
  });

  it('a backlink from an unshared sibling folder does not leak to bob', async () => {
    // Privado/ is not shared, and this note (distinct from the beforeEach's
    // diario.md) links into the folder that is.
    await notes.create('alice', 'Privado/secreto.md', '# Secreto\n\nVer [[Proyectos/erebor]].');

    const asOwner = await listBacklinksSafely('alice', 'alice', 'Proyectos/erebor.md', {
      notes,
      crossOwner,
    });
    expect(asOwner.map((b) => b.sourcePath)).toContain('Privado/secreto.md');

    const asBob = await listBacklinksSafely('bob', 'alice', 'Proyectos/erebor.md', {
      notes,
      crossOwner,
    });
    expect(asBob.map((b) => b.sourcePath)).not.toContain('Privado/secreto.md');
    expect(JSON.stringify(asBob)).not.toContain('secreto');
  });

  it('revoking the grant closes the door again', async () => {
    await sharing.revoke({
      ownerId: 'alice',
      sharedWithUserId: 'bob',
      folderPath: 'Proyectos',
    });

    await expect(
      crossOwner.getNote('bob', 'alice', 'Proyectos/erebor.md'),
    ).rejects.toThrow(expect.objectContaining({ code: 'FORBIDDEN' }));
  });
});

/**
 * The stored path carries the owner's id as its first segment. That is an
 * implementation detail of how one database holds several vaults, and it kept
 * escaping: into the graph, into a backlink target, into the text of a
 * "not found". Users saw an id they never typed, in a URL they could not share.
 */
describe('el id interno no se escapa a las respuestas', () => {
  beforeEach(async () => {
    await notes.createFolder('alice', 'proyectos');
    // El destino primero: enlazar a una nota que todavia no existe es su propio
    // caso, y vive en el test de enlaces pendientes.
    await notes.create('alice', 'proyectos/dos.md', '# Dos');
    await notes.create('alice', 'proyectos/uno.md', '# Uno\n\nMira [[proyectos/dos]].');
  });

  it('el grafo muestra rutas sin el dueño, y las une por id aparte', async () => {
    const g = await notes.graph('alice');

    for (const node of g.nodes) {
      expect(node.path).not.toContain('alice/');
      expect(node.id).toContain('alice/');
    }
    expect(g.nodes.map((n) => n.path).sort()).toEqual(['proyectos/dos.md', 'proyectos/uno.md']);

    // Las aristas siguen hablando en ids, que es lo que las mantiene únicas
    // cuando el grafo incluye carpetas de otro dueño.
    for (const edge of g.edges) {
      expect(g.nodes.some((n) => n.id === edge.source)).toBe(true);
      expect(g.nodes.some((n) => n.id === edge.target)).toBe(true);
    }
  });

  it('el backlink no expone el dueño en el destino', async () => {
    const back = await notes.listLinks('alice', 'proyectos/dos.md');
    expect(back).toHaveLength(1);
    expect(back[0]!.sourcePath).toBe('proyectos/uno.md');
    expect(back[0]!.targetPath).toBe('proyectos/dos.md');
  });

  it('el "no encontrado" nombra la ruta que pidió el usuario', async () => {
    await expect(notes.get('alice', 'proyectos/no-existe.md')).rejects.toThrow(
      'note not found: proyectos/no-existe.md',
    );
  });

  it('el "ya existe" tampoco lo expone', async () => {
    await expect(
      notes.create('alice', 'proyectos/uno.md', 'otra cosa'),
    ).rejects.toThrow('note already exists: proyectos/uno.md');
  });
});

/**
 * El caso tal como apareció probando la app a mano: crear la nota que enlaza
 * antes que su destino, con el prefijo de dueño en el medio. Ahí el backlink no
 * salía marcado como no resuelto — no salía en absoluto, porque el destino
 * pendiente se guarda sin prefijo y la búsqueda lo pide con prefijo.
 */
describe('afinidad entre bóvedas', () => {
  it('no une notas de dueños distintos aunque compartan un tema', async () => {
    await notes.create('alice', 'A/uno.md', '# Uno', { technologies: ['gemini-api'] });
    await notes.create('alice', 'A/dos.md', '# Dos', { technologies: ['gemini-api'] });
    await notes.create('bob', 'B/tres.md', '# Tres', { technologies: ['gemini-api'] });

    const { topics, edges } = await notes.affinity('alice');
    expect(topics).toHaveLength(1);
    expect(topics[0]!.notes).toEqual(['alice/A/dos.md', 'alice/A/uno.md']);
    expect(edges).toHaveLength(1);
    expect(JSON.stringify({ topics, edges })).not.toContain('bob');
  });
});

describe('menciones sin enlazar entre bóvedas', () => {
  it('no lee ni reescribe la bóveda de otro dueño', async () => {
    await notes.create('alice', 'Atlas/_Atlas.md', '# Atlas');
    await notes.create('bob', 'Suyo/nota.md', '# Nota de bob\n\nhabla de Atlas');

    expect((await notes.unlinkedMentions('alice', 'Atlas/_Atlas.md')).incoming).toEqual([]);
    await expect(notes.linkMentions('alice', 'Suyo/nota.md', 'Atlas/_Atlas.md')).rejects.toThrow();
    expect((await notes.get('bob', 'Suyo/nota.md')).body).toContain('habla de Atlas');
  });

  it('el enlace escrito no lleva el id del dueño', async () => {
    await notes.create('alice', 'Atlas/_Atlas.md', '# Atlas');
    await notes.create('alice', 'Otra/nota.md', '# Otra\n\nusa Atlas');
    await notes.linkMentions('alice', 'Otra/nota.md', 'Atlas/_Atlas.md');

    const body = (await notes.get('alice', 'Otra/nota.md')).body;
    expect(body).toContain('[[Atlas/_Atlas|Atlas]]');
    expect(body).not.toContain('alice/');
  });
});

describe('mover dentro de una bóveda', () => {
  it('la nota movida conserva su dueño y sus enlaces siguen resueltos', async () => {
    await notes.create('alice', 'Ideas/bot/concepto.md', '# Concepto\n\nver [[prerrequisitos]]');
    await notes.create('alice', 'Ideas/bot/prerrequisitos.md', '# Pre\n\nver [[concepto]]');

    await notes.move('alice', 'Ideas', 'ideas');

    const { nodes } = await notes.graph('alice');
    expect(nodes.map((n) => n.ownerId)).toEqual(['alice', 'alice']);

    const fromConcepto = await notes.listOutboundLinks('alice', 'ideas/bot/concepto.md');
    expect(fromConcepto).toMatchObject([
      { targetPath: 'ideas/bot/prerrequisitos.md', targetType: 'note' },
    ]);
    const fromPre = await notes.listOutboundLinks('alice', 'ideas/bot/prerrequisitos.md');
    expect(fromPre).toMatchObject([{ targetPath: 'ideas/bot/concepto.md', targetType: 'note' }]);
  });
});

describe('enlaces pendientes con varios dueños', () => {
  it('el backlink aparece cuando alice crea el destino después', async () => {
    await notes.createFolder('alice', 'proyectos');
    await notes.create('alice', 'proyectos/brainstack.md', 'Ver [[proyectos/ideas]].');
    expect(await notes.listLinks('alice', 'proyectos/ideas.md')).toHaveLength(0);

    await notes.create('alice', 'proyectos/ideas.md', '# Ideas');

    const back = await notes.listLinks('alice', 'proyectos/ideas.md');
    expect(back).toHaveLength(1);
    expect(back[0]!.sourcePath).toBe('proyectos/brainstack.md');
    expect(back[0]!.targetType).toBe('note');
  });

  it('la nota de bob no reclama los enlaces pendientes de alice', async () => {
    await notes.createFolder('alice', 'proyectos');
    await notes.create('alice', 'proyectos/uno.md', 'Ver [[proyectos/compartida]].');

    // Bob crea una nota en la misma ruta lógica: no es la que alice esperaba.
    await notes.createFolder('bob', 'proyectos');
    await notes.create('bob', 'proyectos/compartida.md', '# La de bob');

    expect(await notes.listLinks('alice', 'proyectos/compartida.md')).toHaveLength(0);
    expect(await notes.listLinks('bob', 'proyectos/compartida.md')).toHaveLength(0);

    // Y cuando alice sí la crea, el enlace se conecta con la suya.
    await notes.create('alice', 'proyectos/compartida.md', '# La de alice');
    const back = await notes.listLinks('alice', 'proyectos/compartida.md');
    expect(back).toHaveLength(1);
    expect(back[0]!.sourcePath).toBe('proyectos/uno.md');
  });
});

/**
 * The bug that removed the single-user mode: an instance built with the default
 * options stored every note without an owner, so a second account on it read
 * and edited the first one's vault. Built here exactly as `serve.ts` builds it,
 * and driven through the tRPC router the web app calls.
 */
describe('two accounts on a default instance', () => {
  const asUser = (id: string, email: string): User => ({
    id,
    email,
    displayName: null,
    emailVerified: true,
    hasPassword: true,
    hasGoogle: false,
    hasTotp: false,
    createdAt: 0,
    lastLoginAt: null,
  });

  function callerFor(user: User) {
    const services = buildServices({
      db: database.db,
      logger: pino({ level: 'silent' }),
      publicOrigin: 'http://localhost:3000',
      authorizedEmails: new Set(),
    });
    return appRouter.createCaller(buildContext(services, { kind: 'user', user }));
  }

  it('cannot read, list, search or overwrite each other’s notes', async () => {
    const alice = callerFor(asUser('alice', 'alice@brain.test'));
    const bob = callerFor(asUser('bob', 'bob@brain.test'));

    await alice.notes.create({ path: 'Privado/diario.md', content: '# Diario\n\nsecreto de alice' });

    await expect(bob.notes.get({ path: 'Privado/diario.md' })).rejects.toThrow();
    expect(await bob.notes.list()).toEqual([]);
    expect(await bob.search.query({ query: 'secreto' })).toEqual([]);

    // Bob's note at the same path is his own, and leaves alice's untouched.
    await bob.notes.create({ path: 'Privado/diario.md', content: '# Diario\n\nnotas de bob' });
    expect((await alice.notes.get({ path: 'Privado/diario.md' })).body).toContain('alice');
    expect((await bob.notes.get({ path: 'Privado/diario.md' })).body).toContain('bob');
  });

  it('cannot name the other owner to get around it', async () => {
    const alice = callerFor(asUser('alice', 'alice@brain.test'));
    const bob = callerFor(asUser('bob', 'bob@brain.test'));

    await alice.notes.create({ path: 'Privado/diario.md', content: '# Diario\n\nsecreto de alice' });

    await expect(bob.notes.get({ path: 'Privado/diario.md', ownerId: 'alice' })).rejects.toThrow();
    await expect(
      bob.notes.update({ path: 'Privado/diario.md', content: '# pwned', ownerId: 'alice' }),
    ).rejects.toThrow();
    expect((await alice.notes.get({ path: 'Privado/diario.md' })).body).toContain('secreto de alice');
  });

  it('cannot learn private notes through related notes on a shared one', async () => {
    const alice = callerFor(asUser('alice', 'alice@brain.test'));
    const bob = callerFor(asUser('bob', 'bob@brain.test'));

    await alice.notes.create({ path: 'proj/shared.md', content: '# Shared\n\n#client/acme' });
    await alice.notes.create({ path: 'private/hidden.md', content: '# Hidden strategy\n\n#client/acme' });
    await sharing.grant({ ownerId: 'alice', sharedWithUserId: 'bob', folderPath: 'proj', grantedBy: 'alice', accepted: true });

    for (const scope of ['mine', 'shared', 'all'] as const) {
      const related = await bob.notes.related({ path: 'proj/shared.md', ownerId: 'alice', scope });
      expect(JSON.stringify(related)).not.toContain('hidden');
    }
  });

  it('changing a member’s permission says nothing about who else has an account', async () => {
    const alice = callerFor(asUser('alice', 'alice@brain.test'));
    await alice.notes.create({ path: 'proj/a.md', content: '# A' });

    // An account that is not a member and an address with no account at all
    // get the same answer.
    const notMember = await alice.sharing
      .shareWithUser({ folderPath: 'proj', email: 'bob@brain.test' })
      .catch((e: Error) => e.message);
    const noAccount = await alice.sharing
      .shareWithUser({ folderPath: 'proj', email: 'nobody@brain.test' })
      .catch((e: Error) => e.message);
    expect(notMember).toBe(noAccount);

    await sharing.grant({ ownerId: 'alice', sharedWithUserId: 'bob', folderPath: 'proj', grantedBy: 'alice', accepted: true });
    await alice.sharing.shareWithUser({ folderPath: 'proj/', email: 'bob@brain.test', permission: 'write' });
    expect((await sharing.listMyShares('alice')).map((m) => m.permission)).toEqual(['write']);
  });

  it('scores related notes without counting other vaults', async () => {
    const alice = callerFor(asUser('alice', 'alice@brain.test'));
    const bob = callerFor(asUser('bob', 'bob@brain.test'));

    await bob.notes.create({ path: 'a.md', content: '# A\n\n#rare' });
    await bob.notes.create({ path: 'b.md', content: '# B\n\n#rare' });
    const before = await bob.notes.related({ path: 'a.md' });

    for (const n of [1, 2, 3]) {
      await alice.notes.create({ path: `x${n}.md`, content: `# X${n}\n\n#rare` });
    }
    const after = await bob.notes.related({ path: 'a.md' });

    expect(after).toEqual(before);
  });

  it('cannot list or replay each other’s crawls', async () => {
    const alice = callerFor(asUser('alice', 'alice@brain.test'));
    const bob = callerFor(asUser('bob', 'bob@brain.test'));

    await alice.notes.create({ path: 'Privado/diario.md', content: '# Diario\n\nsecreto de alice' });
    const { crawlId } = await alice.notes.gatherContext({ text: 'Diario' });
    expect(crawlId).toEqual(expect.any(String));

    expect((await alice.crawls.list()).items).toMatchObject([
      { id: crawlId, source: 'web', prompt: 'Diario', notes: 1 },
    ]);
    expect((await bob.crawls.list()).items).toEqual([]);
    await expect(bob.crawls.get({ id: crawlId! })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('an API key cannot manage keys, the profile or sharing', async () => {
    const user = asUser('alice', 'alice@brain.test');
    const services = buildServices({
      db: database.db,
      logger: pino({ level: 'silent' }),
      publicOrigin: 'http://localhost:3000',
      authorizedEmails: new Set(),
    });
    const key = await services.apiKeys.create('alice', 'Assistant');
    const viaKey = appRouter.createCaller(
      buildContext(services, { kind: 'apiKey', apiKey: key, user }),
    );

    const refusals = [
      viaKey.apiKeys.create({ name: 'minted' }),
      viaKey.apiKeys.list(),
      viaKey.apiKeys.revoke({ id: key.id }),
      viaKey.auth.updateProfile({ displayName: 'x' }),
      viaKey.sharing.createInvite({ folderPath: 'proj', mode: 'link' }),
      viaKey.sharing.shareWithUser({ folderPath: 'proj', email: 'bob@brain.test' }),
      viaKey.sharing.revoke({ folderPath: 'proj', sharedWithUserId: 'bob' }),
    ];
    for (const call of refusals) {
      await expect(call).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    // Notes still work: that is what the key is for.
    await expect(viaKey.notes.create({ path: 'n.md', content: '# N' })).resolves.toBeTruthy();
  });

  it('records a crawl made with an API key as an assistant’s', async () => {
    const user = asUser('alice', 'alice@brain.test');
    const services = buildServices({
      db: database.db,
      logger: pino({ level: 'silent' }),
      publicOrigin: 'http://localhost:3000',
      authorizedEmails: new Set(),
    });
    const key = await services.apiKeys.create('alice', 'Claude Desktop');
    const viaKey = appRouter.createCaller(
      buildContext(services, { kind: 'apiKey', apiKey: key, user }),
    );
    await viaKey.notes.gatherContext({ text: 'anything' });

    expect((await callerFor(user).crawls.list()).items).toMatchObject([
      { source: 'assistant', client: 'Claude Desktop' },
    ]);
  });
});
