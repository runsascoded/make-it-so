// The test pool's entry. Tests call `createApp(config).fetch` directly, with their own configs.
export default { fetch: () => new Response('test harness') }
