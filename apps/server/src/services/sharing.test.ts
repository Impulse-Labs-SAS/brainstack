import { pgSchema } from '@brainstack/core/pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';


import { SharingService, normalizeFolderPath, pathFallsUnder } from './SharingService.js';
import { createTestDatabase, type TestDatabase } from './testDb.js';

const { users } = pgSchema;

let database: TestDatabase;
let svc: SharingService;
let t = 0;

async function seedUser(id: string, email: string): Promise<void> {
  await database.db.insert(users).values({ id, email, createdAt: Date.now(), updatedAt: 0 });
}

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.close();
});

beforeEach(async () => {
  await database.reset();
  t = 1_000_000;
  svc = new SharingService({ db: database.db, now: () => ++t });
  await seedUser('owner', 'o@x.com');
  await seedUser('alice', 'a@x.com');
  await seedUser('bob', 'b@x.com');
});

describe('normalizeFolderPath / pathFallsUnder', () => {
  it('normaliza slashes', async () => {
    expect(normalizeFolderPath('/foo/bar/')).toBe('foo/bar');
    expect(normalizeFolderPath('\\foo\\')).toBe('foo');
    expect(normalizeFolderPath('')).toBe('');
  });

  it('pathFallsUnder cubre igualdad y prefijo', async () => {
    expect(pathFallsUnder('proyectos/x.md', 'proyectos')).toBe(true);
    expect(pathFallsUnder('proyectos', 'proyectos')).toBe(true);
    expect(pathFallsUnder('proyectos2/x.md', 'proyectos')).toBe(false);
    expect(pathFallsUnder('otra/x.md', 'proyectos')).toBe(false);
  });
});

describe('SharingService — canRead/canWrite', () => {
  it('dueño siempre puede leer/escribir', async () => {
    expect(await svc.canRead('owner', 'owner', 'cualquiera/x.md')).toBe(true);
    expect(await svc.canWrite('owner', 'owner', 'cualquiera/x.md')).toBe(true);
  });

  it('user sin grant no puede leer ni escribir', async () => {
    expect(await svc.canRead('alice', 'owner', 'proyectos/x.md')).toBe(false);
    expect(await svc.canWrite('alice', 'owner', 'proyectos/x.md')).toBe(false);
  });

  it('un grant de write habilita las dos cosas', async () => {
    await svc.grant({
      ownerId: 'owner',
      sharedWithUserId: 'alice',
      folderPath: 'proyectos',
      grantedBy: 'owner',
      accepted: true,
      permission: 'write',
    });
    expect(await svc.canRead('alice', 'owner', 'proyectos/x.md')).toBe(true);
    expect(await svc.canWrite('alice', 'owner', 'proyectos/x.md')).toBe(true);
    expect(await svc.canWrite('alice', 'owner', 'proyectos/sub/y.md')).toBe(true);
    // El grant no se desborda fuera de su carpeta.
    expect(await svc.canWrite('alice', 'owner', 'otra/x.md')).toBe(false);
  });

  it('re-grant cambia el permiso en vez de no hacer nada', async () => {
    const first = await svc.grant({
      ownerId: 'owner',
      sharedWithUserId: 'alice',
      folderPath: 'proyectos',
      grantedBy: 'owner',
      accepted: true,
    });
    expect(await svc.canWrite('alice', 'owner', 'proyectos/x.md')).toBe(false);

    const second = await svc.grant({
      ownerId: 'owner',
      sharedWithUserId: 'alice',
      folderPath: 'proyectos',
      grantedBy: 'owner',
      accepted: true,
      permission: 'write',
    });

    // La misma fila, con otro permiso: subir a write no duplica el share.
    expect(second).toBe(first);
    expect(await svc.canWrite('alice', 'owner', 'proyectos/x.md')).toBe(true);

    // Y baja igual de bien.
    await svc.grant({
      ownerId: 'owner',
      sharedWithUserId: 'alice',
      folderPath: 'proyectos',
      grantedBy: 'owner',
      accepted: true,
      permission: 'read',
    });
    expect(await svc.canWrite('alice', 'owner', 'proyectos/x.md')).toBe(false);
    expect(await svc.canRead('alice', 'owner', 'proyectos/x.md')).toBe(true);
  });

  it('entre grants anidados gana el más ancho, sin importar el orden', async () => {
    await svc.grant({
      ownerId: 'owner',
      sharedWithUserId: 'alice',
      folderPath: 'proyectos',
      grantedBy: 'owner',
      accepted: true,
      permission: 'read',
    });
    await svc.grant({
      ownerId: 'owner',
      sharedWithUserId: 'alice',
      folderPath: 'proyectos/abierto',
      grantedBy: 'owner',
      accepted: true,
      permission: 'write',
    });

    // El read del padre no cancela el write del hijo.
    expect(await svc.canWrite('alice', 'owner', 'proyectos/abierto/x.md')).toBe(true);
    // Y el write del hijo no se derrama sobre el resto del padre.
    expect(await svc.canWrite('alice', 'owner', 'proyectos/otro/x.md')).toBe(false);
    expect(await svc.canRead('alice', 'owner', 'proyectos/otro/x.md')).toBe(true);
  });

  it('las listas dicen qué permiso tiene cada share', async () => {
    await svc.grant({
      ownerId: 'owner',
      sharedWithUserId: 'alice',
      folderPath: 'proyectos',
      grantedBy: 'owner',
      accepted: true,
      permission: 'write',
    });
    await svc.grant({
      ownerId: 'owner',
      sharedWithUserId: 'bob',
      folderPath: 'proyectos',
      grantedBy: 'owner',
      accepted: true,
    });

    const roots = await svc.listSharedRoots('alice');
    expect(roots).toMatchObject([{ folderPath: 'proyectos', permission: 'write' }]);

    const members = await svc.listMyShares('owner');
    expect(members.find((m) => m.userId === 'alice')?.permission).toBe('write');
    expect(members.find((m) => m.userId === 'bob')?.permission).toBe('read');
  });

  it('un grant sin permiso explícito es de lectura', async () => {
    await svc.grant({
      ownerId: 'owner',
      sharedWithUserId: 'alice',
      folderPath: 'proyectos',
      grantedBy: 'owner',
      accepted: true,
    });
    expect(await svc.canRead('alice', 'owner', 'proyectos/x.md')).toBe(true);
    expect(await svc.canRead('alice', 'owner', 'proyectos/sub/y.md')).toBe(true);
    expect(await svc.canWrite('alice', 'owner', 'proyectos/x.md')).toBe(false);
    expect(await svc.canRead('alice', 'owner', 'otra/x.md')).toBe(false);
  });

  it('assertCanRead throw FORBIDDEN sin grant', async () => {
    await expect(svc.assertCanRead('alice', 'owner', 'p/x.md')).rejects.toThrow(
      expect.objectContaining({ code: 'FORBIDDEN' }),
    );
  });
});

describe("SharingService — writes that name somebody else's shared folder", () => {
  beforeEach(async () => {
    await svc.grant({
      ownerId: 'owner',
      sharedWithUserId: 'alice',
      folderPath: 'impulse-labs',
      grantedBy: 'owner',
      accepted: true,
    });
  });

  it('findShadowedShare reconoce la carpeta y quién la comparte', async () => {
    const hit = await svc.findShadowedShare('alice', 'impulse-labs/nota.md');
    expect(hit?.folderPath).toBe('impulse-labs');
    expect(hit?.ownerId).toBe('owner');
    expect(hit?.ownerEmail).toBe('o@x.com');
  });

  it('cubre la carpeta misma y todo lo que cuelga', async () => {
    expect(await svc.findShadowedShare('alice', 'impulse-labs')).not.toBeNull();
    expect(await svc.findShadowedShare('alice', 'impulse-labs/sub/hondo.md')).not.toBeNull();
  });

  it('no se pasa a un nombre que solo empieza igual', async () => {
    expect(await svc.findShadowedShare('alice', 'impulse-labs-viejo/x.md')).toBeNull();
    expect(await svc.findShadowedShare('alice', 'otra/x.md')).toBeNull();
  });

  it('assertNotShadowingShare frena la escritura y dice de quién es', async () => {
    await expect(svc.assertNotShadowingShare('alice', 'impulse-labs/nota.md')).rejects.toThrow(
      expect.objectContaining({ code: 'FORBIDDEN' }),
    );
    await expect(svc.assertNotShadowingShare('alice', 'impulse-labs/nota.md')).rejects.toThrow(
      /o@x\.com/,
    );
  });

  it('deja pasar los paths propios, que son el caso normal', async () => {
    await expect(svc.assertNotShadowingShare('alice', 'mis-cosas/x.md')).resolves.toBeUndefined();
  });

  it('al dueño no lo frena su propia carpeta', async () => {
    // `owner` la comparte, no la recibe: para él el nombre no es ambiguo.
    expect(await svc.findShadowedShare('owner', 'impulse-labs/nota.md')).toBeNull();
    await expect(
      svc.assertNotShadowingShare('owner', 'impulse-labs/nota.md'),
    ).resolves.toBeUndefined();
  });

  it('a un tercero sin grant tampoco, porque para él la carpeta no existe', async () => {
    expect(await svc.findShadowedShare('bob', 'impulse-labs/nota.md')).toBeNull();
  });

});

describe('SharingService — grant / revoke', () => {
  it('grant es idempotente: dos llamadas misma fila', async () => {
    const id1 = await svc.grant({
      ownerId: 'owner',
      sharedWithUserId: 'alice',
      folderPath: 'p',
      grantedBy: 'owner',
      accepted: true,
    });
    const id2 = await svc.grant({
      ownerId: 'owner',
      sharedWithUserId: 'alice',
      folderPath: '/p/',
      grantedBy: 'owner',
      accepted: true,
    });
    expect(id1).toBe(id2);
  });

  it('grant rechaza root y self-share', async () => {
    await expect(
      svc.grant({
        ownerId: 'owner',
        sharedWithUserId: 'alice',
        folderPath: '/',
        grantedBy: 'owner',
        accepted: true,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    await expect(
      svc.grant({
        ownerId: 'owner',
        sharedWithUserId: 'owner',
        folderPath: 'x',
        grantedBy: 'owner',
        accepted: true,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('revoke quita el grant', async () => {
    await svc.grant({
      ownerId: 'owner',
      sharedWithUserId: 'alice',
      folderPath: 'p',
      grantedBy: 'owner',
      accepted: true,
    });
    expect(await svc.canRead('alice', 'owner', 'p/x.md')).toBe(true);
    await svc.revoke({ ownerId: 'owner', sharedWithUserId: 'alice', folderPath: 'p' });
    expect(await svc.canRead('alice', 'owner', 'p/x.md')).toBe(false);
  });
});

describe('SharingService.revokeByEmail', () => {
  const { folderShareInvites } = pgSchema;

  async function seedInvite(id: string, folderPath: string, inviteeEmail: string | null) {
    await database.db.insert(folderShareInvites).values({
      id,
      folderPath,
      ownerId: 'owner',
      mode: inviteeEmail ? 'email' : 'link',
      inviteeEmail,
      permission: 'read',
      tokenHash: `hash-${id}`,
      expiresAt: Date.now() + 100_000,
      createdAt: Date.now(),
    });
  }

  async function revokedIds(): Promise<string[]> {
    const rows = await database.db.select().from(folderShareInvites);
    return rows
      .filter((r) => r.revokedAt !== null)
      .map((r) => r.id)
      .sort();
  }

  it('kills the pending email invite of someone with no account yet', async () => {
    await seedInvite('pending', 'proj', 'new@x.com');
    await seedInvite('nested', 'proj/sub', 'new@x.com');
    await seedInvite('elsewhere', 'other', 'new@x.com');
    await seedInvite('someone-else', 'proj', 'other@x.com');

    await svc.revokeByEmail({ ownerId: 'owner', email: 'new@x.com', folderPath: 'proj' });

    expect(await revokedIds()).toEqual(['nested', 'pending']);
  });

  it('matches the address without case, both ways', async () => {
    await seedInvite('stored-upper', 'proj', 'New@X.com');
    await seedInvite('stored-lower', 'proj/sub', 'new@x.com');

    await svc.revokeByEmail({ ownerId: 'owner', email: ' NEW@x.com ', folderPath: 'proj' });

    expect(await revokedIds()).toEqual(['stored-lower', 'stored-upper']);
  });

  it('kills link invites for the folder too, as revoke does', async () => {
    await seedInvite('link', 'proj', null);
    await svc.revokeByEmail({ ownerId: 'owner', email: 'new@x.com', folderPath: 'proj' });
    expect(await revokedIds()).toEqual(['link']);
  });

  it('takes away the grant when the address has an account', async () => {
    await svc.grant({
      ownerId: 'owner',
      sharedWithUserId: 'alice',
      folderPath: 'proj',
      grantedBy: 'owner',
      accepted: true,
    });
    await svc.revokeByEmail({ ownerId: 'owner', email: 'A@X.com', folderPath: 'proj' });
    expect(await svc.canRead('alice', 'owner', 'proj/x.md')).toBe(false);
  });

  it("does not touch another owner's invites", async () => {
    await database.db.insert(folderShareInvites).values({
      id: 'theirs',
      folderPath: 'proj',
      ownerId: 'bob',
      mode: 'email',
      inviteeEmail: 'new@x.com',
      permission: 'read',
      tokenHash: 'hash-theirs',
      expiresAt: Date.now() + 100_000,
      createdAt: Date.now(),
    });
    await svc.revokeByEmail({ ownerId: 'owner', email: 'new@x.com', folderPath: 'proj' });
    expect(await revokedIds()).toEqual([]);
  });

  it("revoke by account also matches an invite stored with capitals", async () => {
    await seedInvite('upper', 'proj', 'A@X.COM');
    await svc.revoke({ ownerId: 'owner', sharedWithUserId: 'alice', folderPath: 'proj' });
    expect(await revokedIds()).toEqual(['upper']);
  });
});

describe('SharingService — listing', () => {
  it('listSharedRoots devuelve metadata del dueño', async () => {
    await svc.grant({
      ownerId: 'owner',
      sharedWithUserId: 'alice',
      folderPath: 'p',
      grantedBy: 'owner',
      accepted: true,
    });
    const out = await svc.listSharedRoots('alice');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      folderPath: 'p',
      ownerId: 'owner',
      ownerEmail: 'o@x.com',
    });
  });

  it('listMyShares agrupa por folder', async () => {
    await svc.grant({
      ownerId: 'owner',
      sharedWithUserId: 'alice',
      folderPath: 'p',
      grantedBy: 'owner',
      accepted: true,
    });
    await svc.grant({
      ownerId: 'owner',
      sharedWithUserId: 'bob',
      folderPath: 'p',
      grantedBy: 'owner',
      accepted: true,
    });
    const out = await svc.listMyShares('owner');
    expect(out).toHaveLength(2);
    expect(out.map((m) => m.email).sort()).toEqual(['a@x.com', 'b@x.com']);
  });
});

describe('SharingService.revokeUnder', () => {
  it('borra el grant sobre la carpeta y los de adentro', async () => {
    for (const folderPath of ['Gondor', 'Gondor/App']) {
      await svc.grant({
        ownerId: 'owner',
        sharedWithUserId: 'alice',
        folderPath,
        grantedBy: 'owner',
        accepted: true,
      });
    }

    expect(await svc.revokeUnder({ ownerId: 'owner', folderPath: 'Gondor' })).toBe(2);
    expect(await svc.listSharedRoots('alice')).toEqual([]);
  });

  it('no toca una carpeta que apenas comparte el prefijo del nombre', async () => {
    for (const folderPath of ['Gondor', 'Gondor2', 'Gondor-viejo']) {
      await svc.grant({
        ownerId: 'owner',
        sharedWithUserId: 'alice',
        folderPath,
        grantedBy: 'owner',
        accepted: true,
      });
    }

    await svc.revokeUnder({ ownerId: 'owner', folderPath: 'Gondor' });

    expect((await svc.listSharedRoots('alice')).map((r) => r.folderPath).sort()).toEqual([
      'Gondor-viejo',
      'Gondor2',
    ]);
  });

  it('no toca los grants de otro dueño sobre una carpeta del mismo nombre', async () => {
    await seedUser('otro', 'otro@x.com');
    await svc.grant({
      ownerId: 'otro',
      sharedWithUserId: 'alice',
      folderPath: 'Gondor',
      grantedBy: 'otro',
      accepted: true,
    });

    expect(await svc.revokeUnder({ ownerId: 'owner', folderPath: 'Gondor' })).toBe(0);
    expect(await svc.listSharedRoots('alice')).toHaveLength(1);
  });

  it('deja sin efecto la invitación viva que devolvería el acceso', async () => {
    const { folderShareInvites } = pgSchema;
    await database.db.insert(folderShareInvites).values({
      id: 'inv1',
      folderPath: 'Gondor/App',
      ownerId: 'owner',
      mode: 'link',
      permission: 'write',
      tokenHash: 'hash-1',
      expiresAt: Date.now() + 100_000,
      createdAt: Date.now(),
    });

    await svc.revokeUnder({ ownerId: 'owner', folderPath: 'Gondor' });

    const [invite] = await database.db.select().from(folderShareInvites);
    expect(invite?.revokedAt).not.toBeNull();
  });

});

describe('SharingService — leaving and blocking', () => {
  it('a recipient can leave a folder, and what is nested in it', async () => {
    await svc.grant({ ownerId: 'owner', sharedWithUserId: 'alice', folderPath: 'Inbox', grantedBy: 'owner', accepted: true });
    await svc.grant({ ownerId: 'owner', sharedWithUserId: 'alice', folderPath: 'Inbox/sub', grantedBy: 'owner', accepted: true });
    await svc.leave({ userId: 'alice', ownerId: 'owner', folderPath: 'Inbox' });
    expect(await svc.listSharedRoots('alice')).toEqual([]);
  });

  it('blocking leaves every share from that person and refuses new ones', async () => {
    await svc.grant({ ownerId: 'owner', sharedWithUserId: 'alice', folderPath: 'Inbox', grantedBy: 'owner', accepted: true });
    await svc.grant({ ownerId: 'owner', sharedWithUserId: 'alice', folderPath: 'ideas', grantedBy: 'owner', accepted: true });
    await svc.leave({ userId: 'alice', ownerId: 'owner', folderPath: 'Inbox', block: true });

    expect(await svc.listSharedRoots('alice')).toEqual([]);
    await expect(
      svc.grant({ ownerId: 'owner', sharedWithUserId: 'alice', folderPath: 'other', grantedBy: 'owner', accepted: true }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await svc.listBlocked('alice')).toMatchObject([{ ownerId: 'owner', email: 'o@x.com' }]);

    await svc.unblock('alice', 'owner');
    await expect(
      svc.grant({ ownerId: 'owner', sharedWithUserId: 'alice', folderPath: 'other', grantedBy: 'owner', accepted: true }),
    ).resolves.toEqual(expect.any(String));
  });

  it('a share nobody asked for no longer blocks the recipient once left', async () => {
    await svc.grant({ ownerId: 'bob', sharedWithUserId: 'alice', folderPath: 'Inbox', grantedBy: 'bob', accepted: true });
    await expect(svc.assertNotShadowingShare('alice', 'Inbox/note.md')).rejects.toBeTruthy();
    await svc.leave({ userId: 'alice', ownerId: 'bob', folderPath: 'Inbox', block: true });
    await expect(svc.assertNotShadowingShare('alice', 'Inbox/note.md')).resolves.toBeUndefined();
  });

  it('re-granting changes the permission in one row', async () => {
    const a = await svc.grant({ ownerId: 'owner', sharedWithUserId: 'bob', folderPath: 'p', grantedBy: 'owner', accepted: true });
    const b = await svc.grant({
      ownerId: 'owner',
      sharedWithUserId: 'bob',
      folderPath: 'p',
      grantedBy: 'owner',
      accepted: true,
      permission: 'write',
    });
    expect(b).toBe(a);
    expect(await svc.canWrite('bob', 'owner', 'p/x.md')).toBe(true);
  });
});

describe('SharingService — share requests', () => {
  it('holds a request until it is taken, once', async () => {
    const { id } = await svc.requestShare({ ownerId: 'owner', folderPath: 'proj', email: 'B@x.com' });
    expect(await svc.listShareRequests('owner')).toMatchObject([{ id, email: 'b@x.com' }]);
    expect(await svc.canRead('bob', 'owner', 'proj/x.md')).toBe(false);

    expect(await svc.takeShareRequest('alice', id)).toBeNull();
    expect(await svc.takeShareRequest('owner', id)).toMatchObject({ folderPath: 'proj' });
    expect(await svc.takeShareRequest('owner', id)).toBeNull();
  });
});

describe('SharingService — a share waits for its recipient', () => {
  const share = (folderPath: string, extra: { accepted?: boolean; permission?: 'read' | 'write' } = {}) =>
    svc.grant({ ownerId: 'owner', sharedWithUserId: 'alice', folderPath, grantedBy: 'owner', ...extra });

  it('gives nothing until it is accepted', async () => {
    await share('Orbit');
    expect(await svc.canRead('alice', 'owner', 'Orbit/plan.md')).toBe(false);
    expect(await svc.listSharedRoots('alice')).toEqual([]);
    expect(await svc.findShadowedShare('alice', 'Orbit/plan.md')).toBeNull();
    expect(await svc.readersOf('owner', 'Orbit/plan.md')).toEqual(['owner']);
    expect(await svc.listPendingShares('alice')).toMatchObject([
      { folderPath: 'Orbit', ownerId: 'owner', ownerEmail: 'o@x.com' },
    ]);
    expect(await svc.listMyShares('owner')).toMatchObject([{ folderPath: 'Orbit', pending: true }]);

    await svc.acceptShare({ userId: 'alice', ownerId: 'owner', folderPath: 'Orbit' });
    expect(await svc.canRead('alice', 'owner', 'Orbit/plan.md')).toBe(true);
    expect(await svc.listPendingShares('alice')).toEqual([]);
    expect(await svc.listMyShares('owner')).toMatchObject([{ folderPath: 'Orbit', pending: false }]);
  });

  it('starts accepted when the recipient took it themselves', async () => {
    await share('Orbit', { accepted: true });
    expect(await svc.canRead('alice', 'owner', 'Orbit/plan.md')).toBe(true);
  });

  it('starts accepted from someone the recipient already accepted a folder from', async () => {
    await share('Orbit', { accepted: true });
    await share('Ledger');
    expect(await svc.canRead('alice', 'owner', 'Ledger/x.md')).toBe(true);
    // Not from anybody else.
    await svc.grant({ ownerId: 'bob', sharedWithUserId: 'alice', folderPath: 'Atlas', grantedBy: 'bob' });
    expect(await svc.canRead('alice', 'bob', 'Atlas/x.md')).toBe(false);
  });

  it('accepting one accepts what else the same person had waiting', async () => {
    await share('Orbit');
    await share('Ledger');
    await svc.acceptShare({ userId: 'alice', ownerId: 'owner', folderPath: 'Orbit' });
    expect(await svc.canRead('alice', 'owner', 'Ledger/x.md')).toBe(true);
  });

  it('a change of permission neither accepts it nor takes the acceptance back', async () => {
    await share('Orbit');
    await share('Orbit', { permission: 'write' });
    expect(await svc.canRead('alice', 'owner', 'Orbit/x.md')).toBe(false);
    await svc.acceptShare({ userId: 'alice', ownerId: 'owner', folderPath: 'Orbit' });
    await share('Orbit', { permission: 'read' });
    expect(await svc.canRead('alice', 'owner', 'Orbit/x.md')).toBe(true);
  });

  it('turning it down removes it; the owner can share it again', async () => {
    await share('Orbit');
    await svc.declineShare({ userId: 'alice', ownerId: 'owner', folderPath: 'Orbit' });
    expect(await svc.listPendingShares('alice')).toEqual([]);
    expect(await svc.listMyShares('owner')).toEqual([]);
    await share('Orbit');
    expect(await svc.listPendingShares('alice')).toHaveLength(1);
  });

  it('only a waiting share can be answered, and only by its recipient', async () => {
    await share('Orbit');
    await expect(
      svc.acceptShare({ userId: 'bob', ownerId: 'owner', folderPath: 'Orbit' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await svc.acceptShare({ userId: 'alice', ownerId: 'owner', folderPath: 'Orbit' });
    await expect(
      svc.declineShare({ userId: 'alice', ownerId: 'owner', folderPath: 'Orbit' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it("is handed to the recipient's assistant once", async () => {
    await share('Orbit');
    expect(await svc.takeShareNotices('alice')).toMatchObject([{ folderPath: 'Orbit' }]);
    expect(await svc.takeShareNotices('alice')).toEqual([]);
    // Still listed for whoever asks.
    expect(await svc.listPendingShares('alice')).toHaveLength(1);
  });
});
