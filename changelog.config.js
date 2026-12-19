/* global module */
module.exports = {
  commitAll: true,
  types: [
    { type: 'feat', section: 'Added' },
    { type: 'fix', section: 'Fixed' },
    { type: 'perf', section: 'Performance Improvements' },
    { type: 'docs', section: 'Documentation' },
    { type: 'chore', section: 'Chores' },
    { type: 'refactor', section: 'Code Refactoring' },
    { type: 'test', section: 'Tests' },
    { type: 'build', section: 'Build System' },
    { type: 'ci', section: 'Continuous Integration' }
  ],
  scripts: {
    postbump: 'node --run build && git add MMM-RNV.js node_helper.js'
  }
}
