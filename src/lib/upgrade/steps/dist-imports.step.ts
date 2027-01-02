import { Rule, Tree } from '@angular-devkit/schematics';
import { posix } from 'path';
import {
  forEachDescendant,
  parseSource,
  type Node,
} from '../../../utils/source-file.js';
import {
  applyEdits,
  collectSourceFiles,
  getSourceRoots,
  parseOrReport,
  TextEdit,
  UpgradeReport,
} from '../upgrade.utils.js';
import {
  NEST_V12_COMPANION_PACKAGES,
  NEST_V12_PACKAGES,
} from './dependencies.step.js';

/** Packages whose v12 releases still expose the files in their `dist`. */
const OPEN_PACKAGES = ['@nestjs/graphql', '@nestjs/schematics'];

const CLOSED_PACKAGES = Object.keys({
  ...NEST_V12_PACKAGES,
  ...NEST_V12_COMPANION_PACKAGES,
}).filter((name) => !OPEN_PACKAGES.includes(name));

const DIST_PATH = new RegExp(`^(${CLOSED_PACKAGES.join('|')})/dist(/.*)?$`);

/** Files whose names the v12 packages export, but not every v11 release does. */
const PUBLIC_IN_V12 =
  /^@nestjs\/(bullmq\/dist\/interfaces|event-emitter\/dist\/(constants|interfaces)|swagger\/dist\/(constants|interfaces\/open-api-spec))\b/;

/**
 * The v12 packages no longer expose their files, so an import such as
 * `@nestjs/config/dist/interfaces` is not found (error TS2307). Most of what
 * projects import this way is exported by the package itself, too.
 */
export function migrateDistImports(report: UpgradeReport): Rule {
  return (tree: Tree) => {
    const exportedNames = new Map<string, Set<string>>();
    const isExported = (packageName: string, name: string) => {
      let names = exportedNames.get(packageName);
      if (!names) {
        names = new Set();
        collectExports(
          tree,
          `/node_modules/${packageName}/dist/index.d.ts`,
          names,
        );
        exportedNames.set(packageName, names);
      }
      return names.has(name);
    };

    for (const path of collectSourceFiles(tree, getSourceRoots(tree))) {
      const content = tree.read(path)!.toString('utf-8');
      if (!/@nestjs\/[\w-]+\/dist/.test(content)) {
        continue;
      }
      const source = parseOrReport(path, content, report);
      if (!source) {
        continue;
      }

      const edits: TextEdit[] = [];
      for (const statement of source.program.body) {
        if (
          statement.type !== 'ImportDeclaration' &&
          statement.type !== 'ExportNamedDeclaration'
        ) {
          continue;
        }
        const match = DIST_PATH.exec(statement.source?.value ?? '');
        if (!match) {
          continue;
        }
        const [distPath, packageName, file] = match;
        const isPlugin = file === '/plugin';
        const isPublic = PUBLIC_IN_V12.test(distPath);
        const names = statement.specifiers.map(getSpecifierName);
        if (
          isPlugin ||
          (names.length > 0 &&
            names.every(
              (name) => name && (isPublic || isExported(packageName, name)),
            ))
        ) {
          edits.push({
            start: statement.source!.start! + 1,
            end: statement.source!.end! - 1,
            text: isPlugin ? `${packageName}/plugin` : packageName,
          });
        }
      }
      if (edits.length > 0) {
        const targets = new Set(edits.map(({ text }) => `"${text}"`));
        tree.overwrite(path, applyEdits(content, edits));
        report.change(
          `${path}: replaced imports from a "dist" folder, which v12 packages no longer expose, with ${[...targets].join(', ')}`,
        );
      }

      const remaining = new Set<string>();
      forEachDescendant(source.program, (node) => {
        if (
          node.type === 'StringLiteral' &&
          DIST_PATH.test(node.value) &&
          !edits.some(({ start }) => start === node.start! + 1)
        ) {
          remaining.add(`"${node.value}"`);
        }
      });
      if (remaining.size > 0) {
        report.action(
          `${path} uses ${[...remaining].join(', ')}, which v12 no longer exposes (error TS2307). Import what the file needs from the package itself, or copy it if the package does not export it.`,
        );
      }
    }
    return tree;
  };
}

/**
 * Returns the name of what a statement takes from another module, or
 * `undefined` when it takes the whole module.
 */
function getSpecifierName(specifier: Node): string | undefined {
  switch (specifier.type) {
    case 'ImportSpecifier':
      return getName(specifier.imported);
    case 'ExportSpecifier':
      return getName(specifier.local);
    default:
      return undefined;
  }
}

/**
 * Collects the names that the declarations of an installed package export. That
 * is still the v11 release, but v12 exports nearly all of these names as well.
 */
function collectExports(tree: Tree, path: string, names: Set<string>) {
  const content = tree.read(path)?.toString('utf-8') ?? '';
  for (const statement of parseSource(path, content).program.body) {
    if (statement.type === 'ExportAllDeclaration') {
      const target = posix.join(
        posix.dirname(path),
        statement.source.value.replace(/\.js$/, ''),
      );
      const file = [`${target}.d.ts`, `${target}/index.d.ts`].find((file) =>
        tree.exists(file),
      );
      if (file) {
        collectExports(tree, file, names);
      }
    } else if (statement.type === 'ExportNamedDeclaration') {
      const { declaration, specifiers } = statement;
      const declarations =
        declaration?.type === 'VariableDeclaration'
          ? declaration.declarations
          : [declaration];
      for (const node of declarations) {
        if (node && 'id' in node && node.id) {
          names.add(getName(node.id));
        }
      }
      specifiers.forEach(({ exported }) => names.add(getName(exported)));
    }
  }
}

function getName(node: Node): string {
  return node.type === 'StringLiteral'
    ? node.value
    : (node as { name: string }).name;
}
