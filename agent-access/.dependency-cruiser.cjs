const fixtureModules = '^src/(?:fixture-[^/]+|query-fixture)\\.ts$';
const domainModules = '^src/(?:accepted-journal|legacy-copy-cutover|migration-[^/]+|note-id|notes|owner-auth|release-sync-lifecycle|staging-protocol|synced-query-store)\\.ts$';

module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      comment: 'Break the cycle by keeping shared logic in a module that both callers can import.',
      from: { path: '^src/' },
      to: { path: '^src/', circular: true },
    },
    {
      name: 'no-prod-to-fixture',
      severity: 'error',
      comment: 'Move the shared logic into a production module and import it from the fixture.',
      from: { path: '^src/', pathNot: fixtureModules },
      to: { path: fixtureModules },
    },
    {
      name: 'no-test-in-src',
      severity: 'error',
      comment: 'Keep the test adapter in test/ and pass it to production code from the test.',
      from: { path: '^src/' },
      to: { path: '^test/' },
    },
    {
      name: 'no-domain-to-entrypoint',
      severity: 'error',
      comment: 'Pass configuration and bindings from the Worker entrypoint into the domain module.',
      from: { path: domainModules },
      to: { path: '^src/(?:index|access-worker|query-fixture)\\.ts$' },
    },
    {
      name: 'no-store-to-mcp',
      severity: 'error',
      comment: 'Move shared SQL or protocol logic into a domain module and call it from the handler.',
      from: { path: '^src/(?:accepted-journal|synced-query-store|migration-[^/]+|staging-protocol)\\.ts$' },
      to: { path: '^src/(?:synced-query|release-staging|access-worker|index)\\.ts$' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsConfig: { fileName: 'tsconfig.json' },
    tsPreCompilationDeps: true,
  },
};
