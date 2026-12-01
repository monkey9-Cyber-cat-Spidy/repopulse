import type {
  DiscoveredDependency,
  DiscoveredEnvVar,
  DiscoveredModel,
  DiscoveredRoute,
  DiscoveredSymbol,
  EvidencePointer,
  FileScanSummary
} from '../types.js';
import { extractSafeSnippet } from '../redactor.js';

type MultiLangType = 'PYTHON' | 'GO' | 'JAVA' | 'RUST' | 'PHP';

const EXT_TO_LANG: Record<string, MultiLangType> = {
  '.py': 'PYTHON',
  '.go': 'GO',
  '.java': 'JAVA',
  '.rs': 'RUST',
  '.php': 'PHP'
};

export function isMultiLangExtension(ext: string): boolean {
  return ext.toLowerCase() in EXT_TO_LANG;
}

export function getMultiLangName(ext: string): MultiLangType {
  return EXT_TO_LANG[ext.toLowerCase()];
}

function makePointer(
  filePath: string,
  lines: string[],
  lineNum: number,
  astNodeType: string
): EvidencePointer {
  const endLine = Math.min(lines.length, lineNum + 3);
  return {
    filePath,
    startLine: lineNum,
    endLine,
    startColumn: 0,
    endColumn: (lines[lineNum - 1] || '').length,
    astNodeType,
    codeSnippet: extractSafeSnippet(lines, lineNum, endLine),
    confidence: 0.95
  };
}

/**
 * Deterministic static extraction for Python, Go, Java, Rust, and PHP files
 * without executing any code.
 */
export function extractMultiLangEntities(
  content: string,
  lines: string[],
  relativePath: string,
  ext: string
): {
  language: FileScanSummary['language'];
  symbols: DiscoveredSymbol[];
  routes: DiscoveredRoute[];
  models: DiscoveredModel[];
  dependencies: DiscoveredDependency[];
  envVars: DiscoveredEnvVar[];
} {
  const language = getMultiLangName(ext);
  const symbols: DiscoveredSymbol[] = [];
  const routes: DiscoveredRoute[] = [];
  const models: DiscoveredModel[] = [];
  const dependencies: DiscoveredDependency[] = [];
  const envMap = new Map<string, { locations: EvidencePointer[]; defaultVal?: string }>();

  const recordEnv = (varName: string, lineNum: number, nodeType: string, defaultVal?: string) => {
    const ptr = makePointer(relativePath, lines, lineNum, nodeType);
    const existing = envMap.get(varName);
    if (existing) {
      existing.locations.push(ptr);
      if (!existing.defaultVal && defaultVal) existing.defaultVal = defaultVal;
    } else {
      envMap.set(varName, { locations: [ptr], defaultVal });
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const lineNum = i + 1;
    if (!trimmed || (trimmed.startsWith('#') && !trimmed.startsWith('#[')) || trimmed.startsWith('//')) continue;

    if (language === 'PYTHON') {
      // Imports: from x import y / import x
      const fromMatch = trimmed.match(/^from\s+([A-Za-z0-9_.]+)\s+import\s+(.+)/);
      const impMatch = !fromMatch ? trimmed.match(/^import\s+([A-Za-z0-9_.,\s]+)/) : null;
      if (fromMatch) {
        const spec = fromMatch[1];
        dependencies.push({
          sourceFilePath: relativePath,
          importStatement: trimmed,
          importedNames: fromMatch[2].split(',').map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean),
          isDynamic: false,
          rawSpecifier: spec,
          isExternal: !spec.startsWith('.'),
          evidence: makePointer(relativePath, lines, lineNum, 'PythonImportFrom')
        });
      } else if (impMatch) {
        const spec = impMatch[1].split(',')[0].trim().split(/\s+as\s+/)[0];
        dependencies.push({
          sourceFilePath: relativePath,
          importStatement: trimmed,
          importedNames: [spec],
          isDynamic: false,
          rawSpecifier: spec,
          isExternal: true,
          evidence: makePointer(relativePath, lines, lineNum, 'PythonImport')
        });
      }

      // Routes: @app.get("/path") / @router.post("/path") / @app.route("/path")
      const pyRoute = trimmed.match(/^@(?:app|router|bp|blueprint)\.(get|post|put|delete|patch|route)\s*\(\s*['"]([^'"]+)['"]/i);
      if (pyRoute) {
        const rawMethod = pyRoute[1].toUpperCase();
        const httpMethod = (rawMethod === 'ROUTE' ? 'GET' : rawMethod) as DiscoveredRoute['httpMethod'];
        routes.push({
          id: `${httpMethod}_${relativePath}_${lineNum}`,
          httpMethod,
          pathPattern: pyRoute[2],
          fullPath: pyRoute[2],
          middleware: [],
          evidence: makePointer(relativePath, lines, lineNum, `PythonDecorator.${pyRoute[1]}`)
        });
      }

      // Functions & Classes
      const fnMatch = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z0-9_]+)\s*\(/);
      if (fnMatch) {
        symbols.push({
          id: `PY_FN_${fnMatch[1]}_${relativePath}_${lineNum}`,
          name: fnMatch[1],
          kind: 'FUNCTION',
          isExported: !fnMatch[1].startsWith('_'),
          isDefaultExport: false,
          evidence: makePointer(relativePath, lines, lineNum, 'PythonFunctionDef')
        });
      }

      const clsMatch = trimmed.match(/^class\s+([A-Za-z0-9_]+)\s*(?:\(([^)]*)\))?\s*:/);
      if (clsMatch) {
        const name = clsMatch[1];
        const bases = clsMatch[2] || '';
        symbols.push({
          id: `PY_CLS_${name}_${relativePath}_${lineNum}`,
          name,
          kind: 'CLASS',
          isExported: true,
          isDefaultExport: false,
          evidence: makePointer(relativePath, lines, lineNum, 'PythonClassDef')
        });

        if (/Model|BaseModel|Base\b/.test(bases)) {
          models.push({
            id: `PY_MODEL_${name}_${relativePath}`,
            ormType: bases.includes('BaseModel') ? 'CUSTOM' : 'CUSTOM',
            modelName: name,
            fields: [],
            relations: [],
            evidence: makePointer(relativePath, lines, lineNum, 'PythonModelClass')
          });
        }
      }

      // Env vars: os.getenv('X') / os.environ['X'] / os.environ.get('X')
      const pyEnv = trimmed.match(/os\.(?:getenv|environ\.get|environ\[)\s*\(?\s*['"]([A-Z0-9_]+)['"]/);
      if (pyEnv) {
        recordEnv(pyEnv[1], lineNum, 'PythonEnvAccess');
      }
    } else if (language === 'GO') {
      const goImp = trimmed.match(/^(?:import\s+)?(?:[A-Za-z0-9_]+\s+)?"([^"]+)"$/);
      if (goImp) {
        const spec = goImp[1];
        dependencies.push({
          sourceFilePath: relativePath,
          importStatement: trimmed,
          importedNames: [spec.split('/').pop() || spec],
          isDynamic: false,
          rawSpecifier: spec,
          isExternal: spec.includes('.'),
          evidence: makePointer(relativePath, lines, lineNum, 'GoImport')
        });
      }

      const goRoute = trimmed.match(/\.(GET|POST|PUT|DELETE|PATCH|HandleFunc|Handle)\s*\(\s*"([^"]+)"/);
      if (goRoute) {
        const m = goRoute[1].toUpperCase();
        const httpMethod = (m.startsWith('HANDLE') ? 'GET' : m) as DiscoveredRoute['httpMethod'];
        routes.push({
          id: `${httpMethod}_${relativePath}_${lineNum}`,
          httpMethod,
          pathPattern: goRoute[2],
          fullPath: goRoute[2],
          middleware: [],
          evidence: makePointer(relativePath, lines, lineNum, `GoRoute.${goRoute[1]}`)
        });
      }

      const goFn = trimmed.match(/^func\s+(?:\([^)]+\)\s+)?([A-Za-z0-9_]+)\s*\(/);
      if (goFn) {
        symbols.push({
          id: `GO_FN_${goFn[1]}_${relativePath}_${lineNum}`,
          name: goFn[1],
          kind: 'FUNCTION',
          isExported: /^[A-Z]/.test(goFn[1]),
          isDefaultExport: false,
          evidence: makePointer(relativePath, lines, lineNum, 'GoFuncDecl')
        });
      }

      const goStruct = trimmed.match(/^type\s+([A-Za-z0-9_]+)\s+struct\b/);
      if (goStruct) {
        symbols.push({
          id: `GO_STRUCT_${goStruct[1]}_${relativePath}_${lineNum}`,
          name: goStruct[1],
          kind: 'CLASS',
          isExported: /^[A-Z]/.test(goStruct[1]),
          isDefaultExport: false,
          evidence: makePointer(relativePath, lines, lineNum, 'GoStructDecl')
        });
      }

      const goEnv = trimmed.match(/os\.(?:Getenv|LookupEnv)\(\s*"([A-Z0-9_]+)"/);
      if (goEnv) recordEnv(goEnv[1], lineNum, 'GoEnvAccess');
    } else if (language === 'JAVA') {
      const javaImp = trimmed.match(/^import\s+(?:static\s+)?([A-Za-z0-9_.*]+);/);
      if (javaImp) {
        const spec = javaImp[1];
        dependencies.push({
          sourceFilePath: relativePath,
          importStatement: trimmed,
          importedNames: [spec.split('.').pop() || spec],
          isDynamic: false,
          rawSpecifier: spec,
          isExternal: !spec.startsWith('.'),
          evidence: makePointer(relativePath, lines, lineNum, 'JavaImport')
        });
      }

      const javaRoute = trimmed.match(/^@(GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|RequestMapping)\s*\(\s*(?:value\s*=\s*)?"([^"]+)"/);
      if (javaRoute) {
        const mapType = javaRoute[1].replace('Mapping', '').toUpperCase();
        const httpMethod = (mapType === 'REQUEST' ? 'GET' : mapType) as DiscoveredRoute['httpMethod'];
        routes.push({
          id: `${httpMethod}_${relativePath}_${lineNum}`,
          httpMethod,
          pathPattern: javaRoute[2],
          fullPath: javaRoute[2],
          middleware: [],
          evidence: makePointer(relativePath, lines, lineNum, `JavaAnnotation.${javaRoute[1]}`)
        });
      }

      const javaCls = trimmed.match(/^(?:public\s+|private\s+|protected\s+)?(?:abstract\s+)?(?:class|interface)\s+([A-Za-z0-9_]+)/);
      if (javaCls) {
        symbols.push({
          id: `JAVA_CLS_${javaCls[1]}_${relativePath}_${lineNum}`,
          name: javaCls[1],
          kind: 'CLASS',
          isExported: trimmed.startsWith('public'),
          isDefaultExport: false,
          evidence: makePointer(relativePath, lines, lineNum, 'JavaClassDecl')
        });
      }

      const javaEnv = trimmed.match(/System\.getenv\(\s*"([A-Z0-9_]+)"/);
      if (javaEnv) recordEnv(javaEnv[1], lineNum, 'JavaEnvAccess');
    } else if (language === 'RUST') {
      const rsUse = trimmed.match(/^(?:pub\s+)?use\s+([A-Za-z0-9_:{}*,\s]+);/);
      if (rsUse) {
        const spec = rsUse[1].split('::')[0].trim();
        dependencies.push({
          sourceFilePath: relativePath,
          importStatement: trimmed,
          importedNames: [rsUse[1].trim()],
          isDynamic: false,
          rawSpecifier: spec,
          isExternal: spec !== 'crate' && spec !== 'self' && spec !== 'super',
          evidence: makePointer(relativePath, lines, lineNum, 'RustUseDecl')
        });
      }

      const rsRoute = trimmed.match(/^#\[(get|post|put|delete|patch)\(\s*"([^"]+)"/i);
      if (rsRoute) {
        const httpMethod = rsRoute[1].toUpperCase() as DiscoveredRoute['httpMethod'];
        routes.push({
          id: `${httpMethod}_${relativePath}_${lineNum}`,
          httpMethod,
          pathPattern: rsRoute[2],
          fullPath: rsRoute[2],
          middleware: [],
          evidence: makePointer(relativePath, lines, lineNum, `RustActixAttr.${rsRoute[1]}`)
        });
      }

      const rsFn = trimmed.match(/^(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z0-9_]+)\s*[<(]/);
      if (rsFn) {
        symbols.push({
          id: `RS_FN_${rsFn[1]}_${relativePath}_${lineNum}`,
          name: rsFn[1],
          kind: 'FUNCTION',
          isExported: trimmed.startsWith('pub'),
          isDefaultExport: false,
          evidence: makePointer(relativePath, lines, lineNum, 'RustFnDecl')
        });
      }

      const rsStruct = trimmed.match(/^(?:pub\s+)?(?:struct|enum)\s+([A-Za-z0-9_]+)/);
      if (rsStruct) {
        symbols.push({
          id: `RS_STRUCT_${rsStruct[1]}_${relativePath}_${lineNum}`,
          name: rsStruct[1],
          kind: 'CLASS',
          isExported: trimmed.startsWith('pub'),
          isDefaultExport: false,
          evidence: makePointer(relativePath, lines, lineNum, 'RustStructDecl')
        });
      }

      const rsEnv = trimmed.match(/env::var\(\s*"([A-Z0-9_]+)"/);
      if (rsEnv) recordEnv(rsEnv[1], lineNum, 'RustEnvAccess');
    } else if (language === 'PHP') {
      const phpUse = trimmed.match(/^use\s+([A-Za-z0-9_\\]+);/);
      if (phpUse) {
        dependencies.push({
          sourceFilePath: relativePath,
          importStatement: trimmed,
          importedNames: [phpUse[1].split('\\').pop() || phpUse[1]],
          isDynamic: false,
          rawSpecifier: phpUse[1],
          isExternal: true,
          evidence: makePointer(relativePath, lines, lineNum, 'PhpUseDecl')
        });
      }

      const phpRoute = trimmed.match(/Route::(get|post|put|delete|patch)\s*\(\s*['"]([^'"]+)['"]/i);
      if (phpRoute) {
        const httpMethod = phpRoute[1].toUpperCase() as DiscoveredRoute['httpMethod'];
        routes.push({
          id: `${httpMethod}_${relativePath}_${lineNum}`,
          httpMethod,
          pathPattern: phpRoute[2],
          fullPath: phpRoute[2],
          middleware: [],
          evidence: makePointer(relativePath, lines, lineNum, `PhpLaravelRoute.${phpRoute[1]}`)
        });
      }

      const phpFn = trimmed.match(/^(?:public\s+|private\s+|protected\s+)?(?:static\s+)?function\s+([A-Za-z0-9_]+)\s*\(/);
      if (phpFn) {
        symbols.push({
          id: `PHP_FN_${phpFn[1]}_${relativePath}_${lineNum}`,
          name: phpFn[1],
          kind: 'FUNCTION',
          isExported: !trimmed.startsWith('private'),
          isDefaultExport: false,
          evidence: makePointer(relativePath, lines, lineNum, 'PhpFunctionDecl')
        });
      }

      const phpCls = trimmed.match(/^(?:abstract\s+)?class\s+([A-Za-z0-9_]+)/);
      if (phpCls) {
        symbols.push({
          id: `PHP_CLS_${phpCls[1]}_${relativePath}_${lineNum}`,
          name: phpCls[1],
          kind: 'CLASS',
          isExported: true,
          isDefaultExport: false,
          evidence: makePointer(relativePath, lines, lineNum, 'PhpClassDecl')
        });
      }
    }
  }

  const envVars: DiscoveredEnvVar[] = Array.from(envMap.entries()).map(([name, info]) => ({
    name,
    usageCount: info.locations.length,
    locations: info.locations,
    defaultValue: info.defaultVal
  }));

  return { language, symbols, routes, models, dependencies, envVars };
}
