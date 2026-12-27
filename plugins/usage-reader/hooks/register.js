// Gives Claude one tool, mcp__usage-reader__usage: the account's rate-limit figures as of this
// session's last API response. Draws nothing and keeps nothing.
export function register(on) {
  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'usage',
      description: 'Returns the account\'s rate-limit usage as of this session\'s last response: kind (five_hour, seven_day), percentUsed (0-100) and resetsAt.',
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: true,
    })
    return next(e)
  })

  on('tool.call', { tool: 'mcp__usage-reader__usage' }, async ($) => {
    const { rateLimits } = await $.session.usage()
    return { result: rateLimits?.length ? JSON.stringify(rateLimits) : 'No rate-limit figures in this session.' }
  })
}
