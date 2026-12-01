import { describe, expect, it } from 'vitest';

import { provenance } from './provenance.js';

const ME = 'me';
const ANA = 'ana';

describe('provenance', () => {
  it('is own only for a note in my vault that nobody else wrote', () => {
    expect(
      provenance({ viewerId: ME, ownerId: ME, authors: [ME], sharedForWriting: true }),
    ).toEqual({ source: 'own' });
  });

  it('names whoever else wrote a note in my vault, whatever the folder', () => {
    expect(
      provenance({ viewerId: ME, ownerId: ME, authors: [ME, ANA], sharedForWriting: false }),
    ).toEqual({ source: 'shared', writtenBy: [ANA] });
  });

  it('trusts a note with no recorded authors only where nobody else could write', () => {
    expect(provenance({ viewerId: ME, ownerId: ME, authors: [], sharedForWriting: false })).toEqual(
      { source: 'own' },
    );
    expect(provenance({ viewerId: ME, ownerId: ME, authors: [], sharedForWriting: true })).toEqual({
      source: 'shared',
      writtenBy: [],
      authorsUnknown: true,
    });
  });

  it('is shared for a note in somebody else vault, even one I wrote in', () => {
    expect(
      provenance({ viewerId: ME, ownerId: ANA, authors: [ANA, ME], sharedForWriting: false }),
    ).toEqual({ source: 'shared', writtenBy: [ANA] });
    expect(
      provenance({ viewerId: ME, ownerId: ANA, authors: [], sharedForWriting: false }),
    ).toEqual({ source: 'shared', writtenBy: [], authorsUnknown: true });
  });
});
