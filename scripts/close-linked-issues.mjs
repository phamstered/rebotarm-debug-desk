import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

// Only use GitHub's closing links, never arbitrary #mentions in PR text.
const links = `query ($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    id
    defaultBranchRef { name }
    pullRequest(number: $number) {
      mergedAt baseRefName lastEditedAt
      closingIssuesReferences(first: 100, excludeUserLinked: true) {
        pageInfo { hasNextPage }
        nodes {
          id number state repository { id }
          timelineItems(last: 1, itemTypes: [REOPENED_EVENT]) {
            nodes { ... on ReopenedEvent { createdAt } }
          }
        }
      }
    }
  }
}`

const history = `query ($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      userContentEdits(first: 10) { nodes { editedAt diff } }
    }
  }
}`

const close = `mutation ($id: ID!) {
  closeIssue(input: { issueId: $id, stateReason: COMPLETED }) {
    issue { state }
  }
}`

function github(query, variables) {
  const response = JSON.parse(execFileSync('gh', ['api', 'graphql', '--input', '-'], {
    input: JSON.stringify({ query, variables }),
    encoding: 'utf8',
  }))
  if (response.errors?.length) throw new Error(response.errors.map(e => e.message).join(', '))
  return response.data
}

export function reconcile(repository, prNumber, graphql = github) {
  if (!/^[1-9]\d*$/.test(prNumber) || !Number.isSafeInteger(Number(prNumber))) {
    throw new Error('Invalid PR number')
  }
  const [owner, repo] = repository.split('/')
  const variables = { owner, repo, number: Number(prNumber) }
  const { repository: current } = graphql(links, variables)
  const pr = current.pullRequest
  if (!pr.mergedAt || pr.baseRefName !== current.defaultBranchRef.name) {
    console.log(`PR #${prNumber} was not merged into the default branch. Skipping.`)
    return
  }
  const refs = pr.closingIssuesReferences
  if (refs.pageInfo.hasNextPage) throw new Error('Incomplete closing links, refusing partial cleanup')
  console.log(`PR #${prNumber} has ${refs.nodes.length} closing link(s).`)
  // On replay, a later edit may have introduced new closing links. Accept only
  // explicit lines that were also present in the last revision before merge.
  let previousBody
  if (pr.lastEditedAt && pr.lastEditedAt >= pr.mergedAt) {
    const edits = graphql(history, variables).repository.pullRequest.userContentEdits
    previousBody = edits?.nodes.find(edit => edit.editedAt < pr.mergedAt)?.diff ?? ''
  }
  for (const issue of refs.nodes) {
    if (issue.repository.id !== current.id || issue.state !== 'OPEN') continue
    if (previousBody !== undefined &&
        !new RegExp(`^(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?) #${issue.number}$`, 'im').test(previousBody)) {
      console.log(`No verified pre-merge closing line for #${issue.number}. Skipping.`)
      continue
    }
    const reopened = issue.timelineItems.nodes[0]
    if (reopened && reopened.createdAt >= pr.mergedAt) {
      console.log(`Issue #${issue.number} was reopened. Keeping it open.`)
      continue
    }
    const result = graphql(close, { id: issue.id })
    if (result.closeIssue.issue.state !== 'CLOSED') {
      throw new Error(`Issue #${issue.number} did not close`)
    }
    console.log(`Closed #${issue.number} as completed by PR #${prNumber}.`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  reconcile(process.env.GITHUB_REPOSITORY, process.env.PR_NUMBER)
}
