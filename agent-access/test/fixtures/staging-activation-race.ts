import staging from '../../src/staging-fixture';

export default {
  fetch(...[request, env, context]: Parameters<typeof staging.fetch>) {
    if (request.headers.get('X-Test-Delay-Activation') !== 'notes') return staging.fetch(request, env, context);
    const notes = env.NOTES;
    return staging.fetch(request, {
      ...env,
      NOTES: {
        ...notes,
        prepare: notes.prepare.bind(notes),
        async batch<T>(statements: D1PreparedStatement[]) {
          const result = await notes.batch<T>(statements);
          await env.STAGE.prepare('INSERT INTO test_activation_delay VALUES (0)').run();
          for (let attempt = 0; attempt < 480; attempt++) {
            if (await env.STAGE.prepare('SELECT released FROM test_activation_delay').first('released')) return result;
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
          throw new Error('Timed out waiting to release a delayed promotion');
        },
      },
    }, context);
  },
};
