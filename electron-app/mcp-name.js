// mcp-name.js: the name the app registers its MCP server under.
//
// The registration key is what agents show the user ("Calling openmeetings...")
// and what prefixes every tool name (mcp__openmeetings__speak). It was
// 'vibeconferencing' until the Open Meetings rename; LEGACY_MCP_SERVER_NAME is
// kept so the config writers can remove the old entry instead of leaving both,
// and so hooks and allow-lists still recognise agents started on an old config.
const MCP_SERVER_NAME = 'openmeetings';
const LEGACY_MCP_SERVER_NAME = 'vibeconferencing';
const MCP_TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`;
const LEGACY_MCP_TOOL_PREFIX = `mcp__${LEGACY_MCP_SERVER_NAME}__`;
// Hook matchers are regexes over the tool name: match the new and old prefix.
const MCP_TOOL_MATCHER = `mcp__(${MCP_SERVER_NAME}|${LEGACY_MCP_SERVER_NAME})__.*`;

// A permission allow-list with old-prefix entries gets the new-prefix twin of
// each, after it (old ones stay: an agent on an old config still needs them).
// Returns the new array, or null when nothing needed adding.
function withRenamedAllows(allow) {
  if (!Array.isArray(allow)) return null;
  const add = [];
  for (const e of allow) {
    if (typeof e !== 'string' || !e.startsWith(LEGACY_MCP_TOOL_PREFIX)) continue;
    const twin = MCP_TOOL_PREFIX + e.slice(LEGACY_MCP_TOOL_PREFIX.length);
    if (!allow.includes(twin) && !add.includes(twin)) add.push(twin);
  }
  return add.length ? [...allow, ...add] : null;
}

module.exports = {
  MCP_SERVER_NAME, LEGACY_MCP_SERVER_NAME, MCP_TOOL_PREFIX, LEGACY_MCP_TOOL_PREFIX, MCP_TOOL_MATCHER,
  withRenamedAllows,
};
