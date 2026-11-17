import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
if (fs.existsSync(path.join(root, '.env'))) process.loadEnvFile(path.join(root, '.env'));

const env = process.env;
const hasKey = !!(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN);
export const config = {
  port: Number(env.PORT || 3000),
  host: env.HOST || '0.0.0.0',
  dataDir: path.resolve(root, env.DATA_DIR || 'data'),
  // Translation / summary engine:
  //  'anthropic' — Claude API (needs ANTHROPIC_API_KEY); default when a key is present
  //  'local'     — no API: NLLB-200 translation on this server + rule-based extractive summaries (default without a key)
  //  'mock'      — automated tests only; output is visibly labelled as fake
  llmMode: (env.LLM_MODE || (hasKey ? 'anthropic' : 'local')) as 'anthropic' | 'local' | 'mock',
  model: env.ANTHROPIC_MODEL || 'claude-opus-5-5',
  effort: (env.ANTHROPIC_EFFORT || 'medium') as 'low' | 'medium' | 'high',
  concurrency: Math.max(1, Number(env.LLM_CONCURRENCY || (env.LLM_MODE === 'local' || (!env.LLM_MODE && !hasKey) ? 1 : 2))),
  ocrLangs: env.OCR_LANGS || 'eng',
  maxUploadMb: Number(env.MAX_UPLOAD_MB || 80),
  cookieSecure: env.COOKIE_SECURE === '1',
  allowRegistration: env.ALLOW_REGISTRATION !== '0',
};

export const llmConfigured = () => config.llmMode !== 'anthropic' || hasKey;
export const engineLabel = () => (config.llmMode === 'anthropic' ? `Claude API (${config.model})` : config.llmMode === 'local' ? '로컬 번역 모델 NLLB-200 (서버 내 실행)' : '테스트용 모의 번역');

fs.mkdirSync(path.join(config.dataDir, 'originals'), { recursive: true });
