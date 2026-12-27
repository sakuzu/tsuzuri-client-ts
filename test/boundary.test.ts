// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

/**
 * The bounds of the package: its source imports only its own files, Tabane and the zstd it reads
 * the files of the store of blocks with, never a file or a package of an extension; its package
 * depends on no package of an extension; and its public names hold no name of what an extension
 * adds (the protocol names no extension, section 22). The names of the files and of the public names
 * of the extensions are read from `scripts/extension-terms.local.json`, which a maintainer keeps
 * outside the repository, and are not checked without it
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = resolve(ROOT, 'src');

/** The packages the source may import */
const PACKAGES: ReadonlySet<string> = new Set([
  '@sakuzu/tabane',
  '@sakuzu/tabane/columns',
  '@hpcc-js/wasm-zstd',
]);

/** What the extensions are known by */
interface ExtensionTerms {
  /** The files of the client of an extension, which this package does not hold */
  readonly files: readonly string[];
  /** The parts of names of what an extension adds, which no public name holds (in any case) */
  readonly names: readonly string[];
}

const LOCAL_TERMS = resolve(ROOT, 'scripts/extension-terms.local.json');

const TERMS: ExtensionTerms | null = existsSync(LOCAL_TERMS)
  ? (JSON.parse(readFileSync(LOCAL_TERMS, 'utf8')) as ExtensionTerms)
  : null;

/** Every module a source file names: imports, exports from, `import()`, `require()`, references */
function specifiersOf(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.ES2022, true);
  const out: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      out.push(node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node)) {
      const ref = node.moduleReference;
      if (ts.isExternalModuleReference(ref) && ts.isStringLiteral(ref.expression)) {
        out.push(ref.expression.text);
      }
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && callee.text === 'require';
      if (isImport || isRequire) {
        const arg = node.arguments[0];
        // A module named by what is not a string is refused: it cannot be checked
        out.push(arg && ts.isStringLiteral(arg) ? arg.text : '<not a string>');
      }
    } else if (ts.isImportTypeNode(node)) {
      const arg = node.argument;
      if (ts.isLiteralTypeNode(arg) && ts.isStringLiteral(arg.literal)) out.push(arg.literal.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  for (const ref of source.typeReferenceDirectives) out.push(ref.fileName);
  for (const ref of source.referencedFiles) out.push(ref.fileName);
  return out;
}

/**
 * Why a module a source file names is not one it may import (null when it may)
 *
 * @param file - The path of the source file, from `src`
 */
function wrongImport(file: string, specifier: string): string | null {
  if (/^\.\.?\//.test(specifier)) {
    const path = resolve(SRC, dirname(file), specifier.replace(/\.js$/, '.ts'));
    if (!path.startsWith(SRC + sep)) return 'a file out of the source';
    return existsSync(path) ? null : 'a file that is not there';
  }
  return PACKAGES.has(specifier) ? null : 'a package the source may not import';
}

const sourceFiles = readdirSync(SRC, { recursive: true, withFileTypes: true })
  .filter((f) => f.isFile() && f.name.endsWith('.ts'))
  .map((f) => relative(SRC, resolve(f.parentPath, f.name)))
  .sort();

describe('the source of the package', () => {
  it.skipIf(!TERMS)('holds no file of an extension', () => {
    for (const name of TERMS?.files ?? []) expect(sourceFiles).not.toContain(`${name}.ts`);
  });

  for (const f of sourceFiles) {
    it(`imports only its own files, Tabane and zstd: ${f}`, () => {
      const text = readFileSync(resolve(SRC, f), 'utf8');
      const wrong = specifiersOf(f, text)
        .map((s) => [s, wrongImport(f, s)])
        .filter(([, why]) => why !== null);
      expect(wrong).toEqual([]);
    });
  }

  it('is checked for every form of an import', () => {
    const text = [
      '/// <reference types="other" />',
      "import { a } from './not-there.js';",
      "import type { b } from '@other/package';",
      "export { c } from './nor-this.js';",
      "export * from '../outside.js';",
      "const d = await import('./nor-that.js');",
      "const e = require('./nested/file.js');",
      "type F = import('./another.js').F;",
      'const g = await import(name);',
    ].join('\n');
    const found = specifiersOf('x.ts', text);
    expect(found.map((s) => wrongImport('x.ts', s) !== null)).toEqual(found.map(() => true));
    expect(found).toHaveLength(9);
  });

  it('is checked from the directory of the file', () => {
    expect(wrongImport('sequencer-check/run.ts', '../wire.js')).toBeNull();
    expect(wrongImport('sequencer-check/run.ts', './types.js')).toBeNull();
    expect(wrongImport('sequencer-check/run.ts', './wire.js')).not.toBeNull();
    expect(wrongImport('sequencer-check/run.ts', '../../test/vector-runner.js')).not.toBeNull();
  });
});

describe('the package', () => {
  const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as Record<
    string,
    unknown
  >;

  it('depends on Tabane and zstd alone', () => {
    for (const key of [
      'dependencies',
      'peerDependencies',
      'optionalDependencies',
      'bundleDependencies',
      'bundledDependencies',
    ]) {
      const deps = pkg[key];
      const names = Array.isArray(deps) ? deps : Object.keys((deps ?? {}) as object);
      for (const name of names) expect(PACKAGES.has(name as string), `${key}: ${name}`).toBe(true);
    }
  });

  it('depends on no package of an extension, even to develop it', () => {
    const all = Object.keys({
      ...((pkg.dependencies ?? {}) as object),
      ...((pkg.devDependencies ?? {}) as object),
      ...((pkg.peerDependencies ?? {}) as object),
      ...((pkg.optionalDependencies ?? {}) as object),
    });
    expect(all.filter((n) => n.includes('tsuzuri'))).toEqual([]);
  });
});

/** The names an entry exports, and the names of the members of what it exports */
function publicNames(file: string): string[] {
  const program = ts.createProgram([file], {
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022,
    strict: true,
    noEmit: true,
  });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(file);
  if (!source) throw new Error(`no source ${file}`);
  const module = checker.getSymbolAtLocation(source);
  if (!module) throw new Error(`no module ${file}`);
  const out = new Set<string>();
  for (const symbol of checker.getExportsOfModule(module)) {
    out.add(symbol.getName());
    const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    const declared = checker.getDeclaredTypeOfSymbol(target);
    for (const p of declared.getProperties()) out.add(p.getName());
    const decl = target.valueDeclaration ?? target.declarations?.[0];
    if (decl) {
      const valueType = checker.getTypeOfSymbolAtLocation(target, decl);
      for (const p of valueType.getProperties()) out.add(p.getName());
    }
  }
  return [...out].sort();
}

describe('the public names', () => {
  for (const entry of ['index.ts', 'testing.ts', 'rules.ts', 'sequencer-check.ts']) {
    it.skipIf(!TERMS)(`of ${entry} hold no name of what an extension adds`, () => {
      const names = publicNames(resolve(SRC, entry));
      expect(names.length).toBeGreaterThan(entry === 'index.ts' ? 200 : 10);
      const wrong = names.filter((n) => TERMS?.names.some((w) => n.toLowerCase().includes(w)));
      expect(wrong).toEqual([]);
    });
  }
});
