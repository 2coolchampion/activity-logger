import staging from '../../src/staging-fixture';

type Counts = { calls: number; statements: number };

function observe(database: D1Database, counts: Counts): D1Database {
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();

  function statement(original: D1PreparedStatement): D1PreparedStatement {
    const observed = new Proxy(original, {
      get(target, key) {
        const method = Reflect.get(target, key);
        if (key === 'bind') return (...args: unknown[]) => statement(Reflect.apply(method, target, args));
        if (key === 'first' || key === 'all' || key === 'run' || key === 'raw') return (...args: unknown[]) => {
          counts.calls++;
          counts.statements++;
          return Reflect.apply(method, target, args);
        };
        return typeof method === 'function' ? method.bind(target) : method;
      },
    });
    originals.set(observed, original);
    return observed;
  }

  return new Proxy(database, {
    get(target, key) {
      if (key === 'prepare') return (query: string) => statement(target.prepare(query));
      if (key === 'batch') return (statements: D1PreparedStatement[]) => {
        counts.calls++;
        counts.statements += statements.length;
        return target.batch(statements.map((item) => originals.get(item) ?? item));
      };
      const method = Reflect.get(target, key);
      return typeof method === 'function' ? method.bind(target) : method;
    },
  });
}

export default {
  async fetch(...[request, env, context]: Parameters<typeof staging.fetch>) {
    const counts = { calls: 0, statements: 0 };
    const response = await staging.fetch(request, {
      ...env,
      STAGE: observe(env.STAGE, counts),
      NOTES: observe(env.NOTES, counts),
    }, context);
    const measured = new Response(response.body, response);
    measured.headers.set('X-Staging-Scale-D1', `${counts.calls},${counts.statements}`);
    return measured;
  },
};
