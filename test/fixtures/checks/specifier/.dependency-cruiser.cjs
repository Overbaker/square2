module.exports = {
  forbidden: [
    { name: 'no-db', severity: 'error', from: { path: '^src/' }, to: { path: 'lib/db$' } },
  ],
  options: {
    tsConfig: { fileName: 'tsconfig.json' },
    doNotFollow: { path: 'node_modules' },
  },
};
