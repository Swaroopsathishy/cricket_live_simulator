// PM2 process file: `npm run pm2:start` (or `pm2 startOrReload ecosystem.config.js`).
// Settings come from .env, which server.js reads from this folder (cwd below).
module.exports = {
  apps: [
    {
      name: 'live-cricket',
      script: 'server.js',
      cwd: __dirname,
      // Exactly one process: the cache, the RapidAPI call cap and the per-IP limit live in memory.
      // Cluster mode or more instances would multiply RapidAPI usage and split the limits.
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      min_uptime: '10s', // a crash sooner than this after start counts as an unstable restart
      max_restarts: 10, // stop retrying after 10 unstable restarts in a row (e.g. port taken, bad .env)
      exp_backoff_restart_delay: 1000, // wait 1 s, 1.5 s, 2.25 s, ... between crash restarts
      max_memory_restart: '300M',
      kill_timeout: 5000, // the server closes itself within 3 s of SIGINT
      time: true, // timestamps in the logs
      env: { NODE_ENV: 'production' },
    },
  ],
};
