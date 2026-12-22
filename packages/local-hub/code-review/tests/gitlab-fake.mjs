export const HOST = 'gitlab.example.com'
export const REPO = 'group/sub/app'
export const ENCODED_REPO = encodeURIComponent(REPO)
export const MR_IID = 5
export const MR_URL = `https://${HOST}/${REPO}/-/merge_requests/${MR_IID}`
export const DISCUSSION_ID = 'a'.repeat(40)
export const SUMMARY_DISCUSSION_ID = 'b'.repeat(40)
export const OTHER_DISCUSSION_ID = 'd'.repeat(40)

export function makeState() {
  return {
    userId: 7,
    nextNoteId: 10_000,
    notes: [],
    calls: [],
    failPost: false,
    authError: false,
    mrState: 'opened',
    discussions: [
      {
        id: DISCUSSION_ID,
        notes: [
          {
            id: 9001, type: 'DiffNote', system: false, resolvable: true, resolved: false,
            author: { id: 9, username: 'coderabbitai' },
            body: '**🛡️ Security** | **Critical**\n\n**SQL injection**\n\nUser input reaches the query.',
            position: { new_path: 'src/db.js', new_line: 42 },
            created_at: '2026-12-19T07:01:00Z', updated_at: '2026-12-19T07:01:00Z',
          },
          { id: 9002, body: 'Thanks for flagging', author: { id: 7, username: 'me' }, created_at: '2026-12-19T07:02:00Z' },
        ],
      },
      {
        id: SUMMARY_DISCUSSION_ID,
        notes: [{
          id: 9003, type: 'DiscussionNote', system: false, resolvable: false,
          author: { id: 9, username: 'coderabbitai' },
          body: '## Summary by CodeRabbit\nLooks solid overall.\n![Error](https://img.example/x)&nbsp; CI failed\n<details>hidden</details>',
          created_at: '2026-12-19T07:05:00Z', updated_at: '2026-12-19T07:05:00Z',
        }],
      },
      {
        id: 'c'.repeat(40),
        notes: [{ id: 9004, system: true, body: 'added 1 commit', author: { id: 7, username: 'me' }, created_at: '2026-12-19T07:06:00Z' }],
      },
    ],
  }
}

function failure(message, code = 1) {
  return Object.assign(new Error(message), { code, stdout: '', stderr: message })
}

function param(path, name) {
  const query = path.includes('?') ? path.slice(path.indexOf('?') + 1) : ''
  return new URLSearchParams(query).get(name)
}

export function createGlabRunner(state, { clock = () => Date.parse('2026-12-19T08:00:00Z') } = {}) {
  return {
    async run(command, args, options = {}) {
      if (command !== 'glab') throw failure(`unexpected command ${command}`)
      const path = args.at(-1)
      const methodIndex = args.indexOf('-X')
      const method = methodIndex >= 0 ? args[methodIndex + 1] : 'GET'
      const body = options.input ? JSON.parse(options.input) : undefined
      state.calls.push({ command, method, path, body, args: [...args] })
      if (state.authError) throw failure('401 Unauthorized')
      if (path === 'user') return JSON.stringify({ id: state.userId, username: 'me', name: 'Me' })
      const mr = {
        id: 101, iid: MR_IID, title: 'Fix race', web_url: MR_URL,
        source_branch: 'feature/race', target_branch: 'main', state: state.mrState,
        author: { id: state.userId, username: 'me', name: 'Me' }, draft: false,
        updated_at: '2026-12-19T07:00:00Z', description: 'Fixes the race.', target_project_id: 9, source_project_id: 9,
      }
      if (path.startsWith('merge_requests?') || path.startsWith(`projects/${ENCODED_REPO}/merge_requests?`)) {
        return JSON.stringify([mr])
      }
      const base = `projects/${ENCODED_REPO}/merge_requests/${MR_IID}`
      if (path === base) {
        if (method === 'GET') return JSON.stringify(mr)
        throw failure('405 Method Not Allowed')
      }
      if (path.startsWith(`${base}/discussions?`)) {
        const page = Number(param(path, 'page') ?? 1)
        return JSON.stringify(page === 1 ? state.discussions : [])
      }
      if (path.startsWith(`${base}/diffs?`)) {
        return JSON.stringify(state.diffRows ?? [{
          old_path: 'src/db.js', new_path: 'src/db.js', diff: '@@ -1 +1 @@\n-old\n+new', new_file: false,
          deleted_file: false, renamed_file: false,
        }])
      }
      if (path.startsWith(`${base}/notes?`) && method === 'GET') {
        const rows = [...state.notes].sort((a, b) => Number(b.id) - Number(a.id))
        return JSON.stringify(rows)
      }
      if (path === `${base}/notes` && method === 'POST') {
        if (state.failPost) throw failure('500 Internal Server Error')
        const note = {
          id: state.nextNoteId++, body: body.body, author: { id: state.userId, username: 'me' },
          system: false, created_at: new Date(clock()).toISOString(), updated_at: new Date(clock()).toISOString(),
        }
        state.notes.unshift(note)
        return JSON.stringify(note)
      }
      if (path === `${base}/discussions/${DISCUSSION_ID}`) {
        const discussion = state.discussions[0]
        if (method === 'GET') return JSON.stringify(discussion)
        if (method === 'PUT') {
          discussion.notes[0].resolved = body.resolved === true
          return JSON.stringify(discussion)
        }
        throw failure('405 Method Not Allowed')
      }
      if (path === `${base}/discussions/${DISCUSSION_ID}/notes` && method === 'POST') {
        const note = { id: state.nextNoteId++, body: body.body, author: { id: state.userId, username: 'me' }, created_at: new Date(clock()).toISOString() }
        state.discussions[0].notes.push(note)
        return JSON.stringify(note)
      }
      if (path === `${base}/discussions/${OTHER_DISCUSSION_ID}` && method === 'GET') {
        return JSON.stringify({ id: OTHER_DISCUSSION_ID, notes: [{ id: 8000, body: 'Not a bot', author: { id: state.userId, username: 'me' } }] })
      }
      throw failure(`404 Not Found: ${method} ${path}`)
    },
  }
}
