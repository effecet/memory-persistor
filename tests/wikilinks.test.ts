/**
 * The wikilink resolver (src/wikilinks.ts) against the language-neutral
 * fixture tests/fixtures/wikilinks.json — one set of answers any resolver
 * implementation can be held to.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractLinks, NameIndex, linkSlug, casefold, type NameEntry } from '../src/wikilinks.js';

type Fixture = { names: string[]; cases: { id: string; body: string; expect: (string | null)[] }[] };

const fixture = JSON.parse(
  readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'wikilinks.json'), 'utf-8'),
) as Fixture;

function nameOf(idx: NameIndex, entries: NameEntry[], target: string): string | null {
  const r = idx.resolve(target);
  return r.kind === 'hit' ? (entries.find((e) => e.id === r.id && !e.former)?.name ?? null) : null;
}

describe('shared fixture', () => {
  const entries: NameEntry[] = fixture.names.map((name, i) => ({ id: `id-${i}`, name }));
  const idx = new NameIndex(entries);

  it('has cases', () => {
    expect(fixture.cases.length).toBeGreaterThan(10);
  });

  it.each(fixture.cases)('$id', ({ body, expect: want }) => {
    expect(extractLinks(body).map((t) => nameOf(idx, entries, t))).toEqual(want);
  });
});

describe('normalisation', () => {
  it('casefolds the sharp s like Python', () => {
    expect(casefold('Straße')).toBe('strasse');
    expect(linkSlug('Straße naming')).toBe('strasse-naming');
  });
});

describe('write-path-only rules', () => {
  it('a former name resolves to the memory that now has another name', () => {
    const idx = new NameIndex([
      { id: 'a', name: 'New title' },
      { id: 'a', name: 'Old title', former: true },
    ]);
    expect(idx.resolve('Old title')).toEqual({ kind: 'hit', id: 'a', via: 'former', currentName: 'New title' });
    expect(idx.resolve('old-title')).toMatchObject({ kind: 'hit', id: 'a', via: 'former' });
    expect(idx.resolve('New title')).toMatchObject({ kind: 'hit', id: 'a', via: 'current' });
  });

  it("a current name beats another memory's former name", () => {
    const idx = new NameIndex([
      { id: 'a', name: 'Shared title' },
      { id: 'b', name: 'B now' },
      { id: 'b', name: 'Shared title', former: true },
    ]);
    expect(idx.resolve('Shared title')).toMatchObject({ kind: 'hit', id: 'a', via: 'current' });
  });

  it('a former name two memories once had resolves to neither', () => {
    const idx = new NameIndex([
      { id: 'a', name: 'A now' },
      { id: 'b', name: 'B now' },
      { id: 'a', name: 'Was shared', former: true },
      { id: 'b', name: 'Was shared', former: true },
    ]);
    expect(idx.resolve('Was shared')).toEqual({ kind: 'ambiguous', ids: ['a', 'b'] });
  });

  it('a former name repeated for the SAME memory is not ambiguous', () => {
    const idx = new NameIndex([
      { id: 'a', name: 'A now' },
      { id: 'a', name: 'Old', former: true },
      { id: 'a', name: 'Old', former: true },
    ]);
    expect(idx.resolve('Old')).toMatchObject({ kind: 'hit', id: 'a' });
  });

  it('two current names with one casefold key resolve to neither', () => {
    const idx = new NameIndex([
      { id: 'a', name: 'Same Name' },
      { id: 'b', name: 'same name' },
    ]);
    expect(idx.resolve('SAME NAME')).toEqual({ kind: 'ambiguous', ids: ['a', 'b'] });
  });

  it('two current names with one slug resolve to neither by slug', () => {
    const idx = new NameIndex([
      { id: 'a', name: 'Foo: bar' },
      { id: 'b', name: 'Foo — bar' },
    ]);
    expect(idx.resolve('foo-bar')).toEqual({ kind: 'ambiguous', ids: ['a', 'b'] });
    // An exact name still wins before the slug is consulted.
    expect(idx.resolve('Foo: bar')).toMatchObject({ kind: 'hit', id: 'a' });
  });

  it('an alias falls back only when the whole text resolves to nothing', () => {
    const idx = new NameIndex([{ id: 'a', name: 'Alpha' }]);
    expect(idx.resolve('Alpha|the first')).toMatchObject({ kind: 'hit', id: 'a' });
    expect(idx.resolve('Nope|Alpha')).toEqual({ kind: 'none' });
  });

  it('a slug-cut prefix that two names extend resolves to nothing', () => {
    const base = 'a'.repeat(60);
    const idx = new NameIndex([
      { id: 'a', name: `${base} one` },
      { id: 'b', name: `${base} two` },
    ]);
    expect(idx.resolve(base)).toEqual({ kind: 'none' });
  });
});
