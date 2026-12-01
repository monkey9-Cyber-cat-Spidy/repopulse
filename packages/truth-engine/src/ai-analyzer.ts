import type { RepositoryScanResult } from '@repopulse/scanner';
import type { TruthReport } from './types.js';

export interface AiAnalysisOptions {
  apiKey?: string;
  model?: string;
  question?: string;
  truthReport?: TruthReport;
}

export interface AiAnalysisResult {
  provider: 'GROQ' | 'DETERMINISTIC_FALLBACK';
  model: string;
  answer: string;
  groundedFacts: {
    filesAnalyzed: number;
    routesAnalyzed: number;
    modelsAnalyzed: number;
    languagesDetected: string[];
    truthScore?: number;
  };
  generatedAt: string;
}

/**
 * Tier 3 Reasoning: Groq-powered Architecture & Risk Analyzer.
 * Enforces "Evidence Before Intelligence" — only verified AST facts are passed
 * to Groq, and the model is strictly constrained to cite real files and lines.
 */
export async function analyzeWithGroq(
  scan: RepositoryScanResult,
  options: AiAnalysisOptions = {}
): Promise<AiAnalysisResult> {
  const apiKey = (options.apiKey || process.env.GROQ_API_KEY || '').trim();
  const model = options.model || 'llama-3.3-70b-versatile';

  const languages = Array.from(
    new Set(Array.from(scan.files.values()).map((f) => f.language).filter((l) => l !== 'UNKNOWN'))
  );

  const groundedFacts = {
    filesAnalyzed: scan.totalFiles,
    routesAnalyzed: scan.allRoutes.length,
    modelsAnalyzed: scan.allModels.length,
    languagesDetected: languages,
    truthScore: options.truthReport?.truthScore
  };

  // Build compact, deterministic AST context
  const routeLines = scan.allRoutes
    .slice(0, 35)
    .map((r) => `- ${r.httpMethod} ${r.fullPath} (${r.evidence.filePath}:${r.evidence.startLine})`)
    .join('\n');

  const modelLines = scan.allModels
    .slice(0, 20)
    .map((m) => `- ${m.ormType} Model: ${m.modelName} (${m.evidence.filePath}:${m.evidence.startLine})`)
    .join('\n');

  const envLines = scan.allEnvVars
    .slice(0, 20)
    .map((e) => `- process.env.${e.name} (used ${e.usageCount}x, default=${e.defaultValue ?? 'none'})`)
    .join('\n');

  const fileLines = Array.from(scan.files.values())
    .sort((a, b) => b.loc - a.loc)
    .slice(0, 20)
    .map((f) => `- ${f.relativePath} [${f.language}, ${f.loc} LOC, ${f.routes.length} routes, ${f.symbols.length} symbols]`)
    .join('\n');

  const question =
    options.question?.trim() ||
    'Provide a concise architectural overview, highlight the highest-risk undocumented or tightly-coupled modules, and recommend where to add characterization tests first.';

  if (!apiKey) {
    // Deterministic grounded fallback when no GROQ_API_KEY is configured
    const topFiles = Array.from(scan.files.values())
      .sort((a, b) => b.loc - a.loc)
      .slice(0, 3)
      .map((f) => `${f.relativePath} (${f.loc} LOC)`)
      .join(', ');

    const fallbackAnswer = [
      `### Deterministic Architecture Brief for \`${scan.repositoryName}\``,
      `- **Scope:** ${scan.totalFiles} files, ${scan.totalLOC.toLocaleString()} LOC across [${languages.join(', ') || 'JS/TS'}].`,
      `- **Entrypoints:** ${scan.entrypoints.length ? scan.entrypoints.join(', ') : 'None auto-detected'}.`,
      `- **API Surface:** ${scan.allRoutes.length} HTTP endpoints, ${scan.allModels.length} data models, ${scan.allEnvVars.length} environment variables.`,
      `- **Largest / Core Modules:** ${topFiles || 'N/A'}.`,
      options.truthReport
        ? `- **Documentation Truth Score:** ${options.truthReport.truthScore}% (${options.truthReport.breakdown.verified} verified, ${options.truthReport.breakdown.contradicted} contradicted, ${options.truthReport.breakdown.undocumented} undocumented).`
        : '',
      `\n> *Tip: Set \`GROQ_API_KEY\` (or enter a Groq key in the UI) to enable live \`${model}\` deep architectural reasoning over these AST facts.*`
    ]
      .filter(Boolean)
      .join('\n');

    return {
      provider: 'DETERMINISTIC_FALLBACK',
      model: 'deterministic-ast-summary',
      answer: fallbackAnswer,
      groundedFacts,
      generatedAt: new Date().toISOString()
    };
  }

  const systemPrompt = `You are RepoPulse AI Analyzer, an evidence-grounded software architect.
CORE RULE: Evidence Before Intelligence.
- ONLY cite file paths, routes, models, env vars, and line numbers present in the AST EVIDENCE below.
- NEVER invent files, endpoints, or line numbers. If a fact is not in the evidence, state "UNKNOWN / UNVERIFIED".
- Be concise, structured, and actionable.`;

  const userPrompt = `REPOSITORY: ${scan.repositoryName}
FILES: ${scan.totalFiles} | LOC: ${scan.totalLOC} | LANGUAGES: ${languages.join(', ')}
ENTRYPOINTS: ${scan.entrypoints.join(', ') || 'None'}
TRUTH SCORE: ${options.truthReport ? `${options.truthReport.truthScore}%` : 'N/A'}

TOP FILES:
${fileLines || 'None'}

DISCOVERED ROUTES (sample):
${routeLines || 'None'}

DATA MODELS:
${modelLines || 'None'}

ENVIRONMENT VARIABLES:
${envLines || 'None'}

USER QUESTION:
${question}`;

  const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      max_tokens: 900,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ]
    })
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Groq API error (${response.status}): ${errText}`);
  }

  const data = (await response.json()) as any;
  const answer = data?.choices?.[0]?.message?.content || 'No response returned by Groq.';

  return {
    provider: 'GROQ',
    model,
    answer,
    groundedFacts,
    generatedAt: new Date().toISOString()
  };
}
