import staging from '../../src/staging-fixture';

export default {
  async fetch(...[request, env, context]: Parameters<typeof staging.fetch>) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/test/stage-delay/')) {
      const mode = path.split('/').at(-1);
      const waiting = await env.STAGE.prepare('SELECT released FROM test_activation_delay WHERE mode = ?')
        .bind(mode).first<number>('released');
      return new Response(null, { status: waiting === 0 ? 200 : 404 });
    }
    const mode = request.headers.get('X-Test-Delay');
    if (mode !== 'notes' && mode !== 'fragments' && mode !== 'cancel') return staging.fetch(request, env, context);
    const binding = mode === 'notes' ? 'NOTES' : 'STAGE';
    const db = env[binding];
    let heldFragments = false;
    return staging.fetch(request, {
      ...env,
      [binding]: {
        ...db,
        prepare: db.prepare.bind(db),
        async batch<T>(statements: D1PreparedStatement[]) {
          const result = mode === 'cancel' ? null : await db.batch<T>(statements);
          if (mode === 'fragments') {
            if (heldFragments || !result?.some(({ results }) => results.some((row) =>
              typeof row === 'object' && row !== null && 'part' in row,
            ))) return result!;
            heldFragments = true;
          }
          await env.STAGE.prepare('INSERT INTO test_activation_delay VALUES (?, 0)').bind(mode).run();
          for (let attempt = 0; attempt < 480; attempt++) {
            if (await env.STAGE.prepare('SELECT released FROM test_activation_delay WHERE mode = ?')
              .bind(mode).first('released')) return result ?? db.batch<T>(statements);
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
          throw new Error('Timed out waiting to release the delayed request');
        },
      },
    }, context);
  },
};
