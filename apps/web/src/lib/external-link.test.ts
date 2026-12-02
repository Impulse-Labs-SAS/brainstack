import { describe, expect, it } from 'vitest';

import { externalLinkDestination, leavesPage } from './external-link';

const own = ['https://brain.example.com', 'http://localhost:3000'];
const base = 'https://brain.example.com/notes/a';

describe('externalLinkDestination', () => {
  it('names the full host of a link to another site', () => {
    expect(externalLinkDestination('https://elsewhere.example/p?d=x', own, base)).toEqual({
      kind: 'web',
      host: 'elsewhere.example',
      href: 'https://elsewhere.example/p?d=x',
    });
  });

  it('treats protocol-relative and backslash forms as another site', () => {
    expect(externalLinkDestination('//elsewhere.example/p', own, base)).toMatchObject({
      host: 'elsewhere.example',
    });
    expect(externalLinkDestination('/\\elsewhere.example/p', own, base)).toMatchObject({
      host: 'elsewhere.example',
    });
  });

  it('keeps a look-alike domain in punycode', () => {
    expect(externalLinkDestination('https://brаin.example.com/', own, base)).toMatchObject({
      host: 'xn--brin-63d.example.com',
    });
  });

  it('shows the port and treats another port or scheme of our host as external', () => {
    expect(externalLinkDestination('https://brain.example.com:8443/', own, base)).toMatchObject({
      host: 'brain.example.com:8443',
    });
    expect(externalLinkDestination('http://brain.example.com/', own, base)).toMatchObject({
      kind: 'web',
    });
  });

  it('lets links to our own origins through', () => {
    expect(externalLinkDestination('/notes/b', own, base)).toBeNull();
    expect(externalLinkDestination('#heading', own, base)).toBeNull();
    expect(externalLinkDestination('https://brain.example.com/notes/b', own, base)).toBeNull();
    expect(externalLinkDestination('http://localhost:3000/api/x', own, base)).toBeNull();
  });

  it('asks before another scheme', () => {
    expect(externalLinkDestination('mailto:someone@example.com', own, base)).toEqual({
      kind: 'other',
      scheme: 'mailto',
      href: 'mailto:someone@example.com',
    });
  });

  it('asks before an address that does not parse', () => {
    expect(externalLinkDestination('http://[bad', own, base)).toEqual({
      kind: 'other',
      scheme: '',
      href: 'http://[bad',
    });
  });
});

describe('leavesPage', () => {
  it('is true for absolute, protocol-relative and other-scheme links', () => {
    expect(leavesPage('https://elsewhere.example/')).toBe(true);
    expect(leavesPage('//elsewhere.example/')).toBe(true);
    expect(leavesPage('/\\elsewhere.example/')).toBe(true);
    expect(leavesPage('mailto:a@b.example')).toBe(true);
  });

  it('is false for paths and fragments', () => {
    expect(leavesPage('/notes/b')).toBe(false);
    expect(leavesPage('b.md')).toBe(false);
    expect(leavesPage('#heading')).toBe(false);
  });
});
