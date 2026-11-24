const base = {
  app: 'demo-shop',
  sandbox: process.env.SANDBOX_NAME ?? null,
};

function write(level, msg, fields) {
  console.log(JSON.stringify({ time: new Date().toISOString(), level, ...base, msg, ...fields }));
}

export const log = {
  info: (msg, fields = {}) => write('info', msg, fields),
  error: (msg, fields = {}) => write('error', msg, fields),
};
