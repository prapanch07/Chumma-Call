// Dummy env so modules that read config can be imported in unit tests (no network is used).
Object.assign(process.env, {
  PLIVO_AUTH_ID: 'MATESTAUTHID',
  PLIVO_AUTH_TOKEN: 'test-token',
  PLIVO_PHONE_NUMBER: '+918000000000',
  GEMINI_API_KEY: 'test',
  ELEVENLABS_API_KEY: 'test',
  ELEVENLABS_VOICE_ID: 'voice',
  LOG_LEVEL: 'silent',
});
const { initConfig } = await import('../src/config.js');
const { setLogLevel } = await import('../src/logger.js');
initConfig(process.env);
setLogLevel('silent');
