/**
 * Gitee MCP tool registry (pure JavaScript port of operations/**).
 *
 * Every tool mirrors the schema and endpoint of oschina/mcp-gitee, but calls
 * the Gitee REST API directly with fetch() instead of running the Go binary.
 * Tool handlers receive (env, args) and return the text content for the MCP
 * response; GiteeError is converted into an isError tool result by mcp.js.
 */
import {
  GiteeError,
  decodeFileContent,
  giteeGetText,
  giteeRequest,
  giteeSendText,
  giteeSendVoid,
} from "./gitee.js";

// ---------------------------------------------------------------------------
// Schema helpers
// ---------------------------------------------------------------------------

const str = (description, extra = {}) => ({ type: "string", description, ...extra });
const num = (description, extra = {}) => ({ type: "number", description, ...extra });
const bool = (description, extra = {}) => ({ type: "boolean", description, ...extra });
const enums = (...values) => ({ enum: values });

function schema(properties, required = []) {
  const result = { type: "object", properties };
  if (required.length > 0) result.required = required;
  return result;
}

// ---------------------------------------------------------------------------
// Argument helpers
// ---------------------------------------------------------------------------

/** Convert a string/number argument to an integer, like SafelyConvertToInt. */
function toInt(value, name = "number") {
  let parsed;
  if (typeof value === "number") {
    parsed = value;
  } else if (typeof value === "string" && value.trim() !== "") {
    parsed = Number(value);
  } else {
    throw new GiteeError("param", `Invalid parameter: ${name}: must be an integer value`);
  }
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    throw new GiteeError("param", `Invalid parameter: ${name}: must be an integer value`);
  }
  return parsed;
}

/** Convert a string/number argument to a string, like SafelyGetString. */
function asString(value, name) {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  throw new GiteeError("param", `Invalid parameter: ${name}: must be a string`);
}

function requirePath(value, name) {
  if (typeof value !== "string" || value === "") {
    throw new GiteeError("param", `Missing required parameter: ${name}`);
  }
  return value;
}

// Reusable field definitions (descriptions kept in sync with the Go source).
const ownerField = str("The space address to which the repository belongs (the address path of the enterprise, organization or individual)");
const repoField = str("The path of the repository");
const ownerOrRepo = {
  owner: ownerField,
  repo: repoField,
};

// ---------------------------------------------------------------------------
// Repository tools
// ---------------------------------------------------------------------------

const listUserRepos = {
  name: "list_user_repos",
  description: "List user authorized repositories",
  inputSchema: schema(
    {
      visibility: str("Visibility of repository", enums("public", "private", "all")),
      affiliation: str(
        "Affiliation between user and repository",
        enums("owner", "collaborator", "organization_member", "enterprise_member", "admin"),
      ),
      type: str(
        "Filter user repositories: their creation (owner), personal (personal), their membership (member), public (public), private (private), cannot be used together with visibility or affiliation parameters, otherwise a 422 error will be reported",
        enums("all", "owner", "personal", "member", "public", "private"),
      ),
      sort: str(
        "Sorting method: creation time (created), update time (updated), last push time (pushed), warehouse ownership and name (full_name). Default: full_name",
        { ...enums("created", "updated", "pushed", "full_name"), default: "full_name" },
      ),
      direction: str("Sorting direction: ascending (asc), descending (desc). Default: asc", {
        ...enums("asc", "desc"),
        default: "asc",
      }),
      q: str("Search keywords"),
      page: num("Page number", { default: 1 }),
      per_page: num("Number of results per page", { default: 20 }),
    },
  ),
  handler: (env, args) => giteeGetText(env, "/user/repos", args),
};

const getFileContent = {
  name: "get_file_content",
  description: "Get the content of the specified file in the repository",
  inputSchema: schema(
    {
      ...ownerOrRepo,
      path: str("The path of the file"),
      ref: str("The branch name or commit ID"),
    },
    ["owner", "repo", "path"],
  ),
  async handler(env, args) {
    const owner = asString(args.owner, "owner");
    const repo = asString(args.repo, "repo");
    const path = asString(args.path, "path");
    const escapedPath = path.split("/").map(encodeURIComponent).join("/");
    const text = await giteeRequest(env, {
      method: "GET",
      path: `/repos/${owner}/${repo}/contents/${escapedPath}`,
      query: { ref: typeof args.ref === "string" ? args.ref : "" },
    });
    return decodeFileContent(text);
  },
};

const searchFilesByContent = {
  name: "search_files_by_content",
  description: "Search files by content in a repository",
  inputSchema: schema(
    {
      ...ownerOrRepo,
      query: str("The search keywords"),
      ref: str("Branch, tag, or commit to search; defaults to the repository's default branch"),
      limit: num("Maximum number of search results to return (1-100)", { default: 20 }),
      paths: str("Comma-separated list of paths or glob patterns to limit the search scope"),
      before_context: num("Number of context lines to include before each match"),
      after_context: num("Number of context lines to include after each match"),
      literal_pathspec: bool("Treat provided paths as literal strings and disable glob matching", { default: false }),
    },
    ["owner", "repo", "query"],
  ),
  handler(env, args) {
    const owner = asString(args.owner, "owner");
    const repo = asString(args.repo, "repo");
    return giteeGetText(env, `/repos/${owner}/${repo}/search/files_by_content`, args);
  },
};

const createRepo = {
  name: "create_repo",
  description: "Create a repository (user, org, or enterprise)",
  inputSchema: schema(
    {
      owner_type: str("Owner type: user (personal), org (organization), or enterprise", {
        ...enums("user", "org", "enterprise"),
      }),
      name: str("Repository name"),
      description: str("Repository description"),
      homepage: str("Repository homepage"),
      auto_init: bool("Whether to initialize the repository with a README file", { default: false }),
      private: bool("Whether the repository is private", { default: true }),
      path: str("Repository path (for customization)"),
      org: str("Organization path (required when owner_type is org)"),
      enterprise: str("Enterprise path (required when owner_type is enterprise)"),
    },
    ["owner_type", "name"],
  ),
  handler(env, args) {
    let path;
    switch (args.owner_type) {
      case "user":
        path = "/user/repos";
        break;
      case "org":
        path = `/orgs/${requirePath(args.org, "org")}/repos`;
        break;
      case "enterprise":
        path = `/enterprises/${requirePath(args.enterprise, "enterprise")}/repos`;
        break;
      default:
        throw new GiteeError("param", "invalid owner_type: must be user, org, or enterprise");
    }
    return giteeSendText(env, "POST", path, args);
  },
};

const createRelease = {
  name: "create_release",
  description: "Create a release",
  inputSchema: schema(
    {
      ...ownerOrRepo,
      tag_name: str("The name of the tag"),
      name: str("The name of the release"),
      body: str("The description of the release"),
      prerelease: bool("Whether the release is a prerelease", { default: false }),
      target_commitish: str("The branch name or commit SHA, defaults to the repository's default branch"),
    },
    ["owner", "repo", "tag_name", "name", "body", "target_commitish"],
  ),
  handler(env, args) {
    const owner = asString(args.owner, "owner");
    const repo = asString(args.repo, "repo");
    return giteeSendText(env, "POST", `/repos/${owner}/${repo}/releases`, args);
  },
};

const listReleases = {
  name: "list_releases",
  description: "List repository releases",
  inputSchema: schema(
    {
      ...ownerOrRepo,
      page: num("Current page number", { default: 1 }),
      per_page: num("Number of results per page, maximum 100", { default: 20 }),
      direction: str("Optional. Ascending/descending. Not filled in is ascending", enums("asc", "desc")),
    },
    ["owner", "repo"],
  ),
  handler(env, args) {
    const owner = asString(args.owner, "owner");
    const repo = asString(args.repo, "repo");
    return giteeGetText(env, `/repos/${owner}/${repo}/releases`, args);
  },
};

const searchOpenSourceRepositories = {
  name: "search_open_source_repositories",
  description: "Search open source repositories on Gitee",
  inputSchema: schema(
    {
      q: str("Search keywords"),
      from: num("Search starting position", { default: 0 }),
      size: num("Page size", { default: 20 }),
      sort_by_f: str("Sorting field", enums("star", "last_push_at")),
    },
    ["q"],
  ),
  handler: (env, args) => giteeGetText(env, "/search/repos", args, { skipAuth: true }),
};

const forkRepository = {
  name: "fork_repository",
  description: "Fork a repository",
  inputSchema: schema(
    {
      ...ownerOrRepo,
      organization: str(
        "The full address of the organization space to which the repository belongs, default for current user",
      ),
      name: str("The name of the forked repository, default is the same as the original repository"),
      path: str("The path of the forked repository, default is the same as the original repository"),
    },
    ["owner", "repo"],
  ),
  handler(env, args) {
    const owner = asString(args.owner, "owner");
    const repo = asString(args.repo, "repo");
    return giteeSendText(env, "POST", `/repos/${owner}/${repo}/forks`, args);
  },
};

const compareBranchesTags = {
  name: "compare_branches_tags",
  description: "Compare two branches, tags, or commits in a repository",
  inputSchema: schema(
    {
      ...ownerOrRepo,
      base: str("The base branch, tag, or commit SHA to compare from"),
      head: str("The head branch, tag, or commit SHA to compare to"),
    },
    ["owner", "repo", "base", "head"],
  ),
  handler(env, args) {
    const owner = asString(args.owner, "owner");
    const repo = asString(args.repo, "repo");
    const base = encodeURIComponent(asString(args.base, "base"));
    const head = encodeURIComponent(asString(args.head, "head"));
    return giteeGetText(env, `/repos/${owner}/${repo}/compare/${base}...${head}`, undefined);
  },
};

// ---------------------------------------------------------------------------
// Pull request tools
// ---------------------------------------------------------------------------

const basicPullProps = {
  body: str("The body of the pull request"),
  milestone_number: str("The milestone number of the pull request"),
  labels: str("The labels of the pull request. example: bug,performance"),
  issue: str("The issue of the pull request"),
  assignees: str("The assignees of the pull request, example: (username1,username2)"),
  testers: str("The testers of the pull request, example: (username1,username2)"),
  assignees_number: num("The min number of assignees need accept of the pull request"),
  testers_number: num("The min number of testers need accept of the pull request"),
  draft: bool("Whether to set the pull request as draft"),
};

const listRepoPulls = {
  name: "list_repo_pulls",
  description: "List repository pulls",
  inputSchema: schema(
    {
      state: str("State of the pull request", enums("open", "closed", "merged", "all")),
      head: str("Source branch of the PR. Format: branch or username:branch"),
      base: str("Target branch name for the pull request"),
      sort: str("Sort field, default by creation time", enums("created", "updated", "popularity", "long-running")),
      since: str("Start update time in ISO 8601 format"),
      direction: str("Ascending/descending order", enums("asc", "desc")),
      milestone_number: num("Milestone number (ID)"),
      labels: str("Comma-separated labels, e.g.: bug,performance"),
      page: num("Current page number", { default: 1 }),
      per_page: num("Items per page (max 100)", { default: 20 }),
      author: str("PR creator's username"),
      assignee: str("Reviewer's username"),
      tester: str("Tester's username"),
      owner: str("Repository owner's namespace"),
      repo: str("Repository namespace"),
    },
    ["owner", "repo"],
  ),
  handler(env, args) {
    const owner = asString(args.owner, "owner");
    const repo = asString(args.repo, "repo");
    return giteeGetText(env, `/repos/${owner}/${repo}/pulls`, args);
  },
};

const createPull = {
  name: "create_pull",
  description: "Create a pull request",
  inputSchema: schema(
    {
      ...ownerOrRepo,
      ...basicPullProps,
      title: str("The title of the pull request"),
      head: str(
        "The source branch of the pull request, Format: branch (master) or: path_with_namespace:branch (oschina/gitee:master)",
      ),
      base: str("The target branch of the pull request"),
    },
    ["owner", "repo", "title", "head", "base"],
  ),
  handler(env, args) {
    const owner = asString(args.owner, "owner");
    const repo = asString(args.repo, "repo");
    return giteeSendText(env, "POST", `/repos/${owner}/${repo}/pulls`, args);
  },
};

const updatePull = {
  name: "update_pull",
  description: "Update a pull request",
  inputSchema: schema(
    {
      ...ownerOrRepo,
      ...basicPullProps,
      number: num("The number of the pull request"),
      title: str("The title of the pull request"),
      state: str("The state of the pull request", enums("closed", "open")),
    },
    ["owner", "repo", "number"],
  ),
  handler(env, args) {
    const owner = asString(args.owner, "owner");
    const repo = asString(args.repo, "repo");
    const number = toInt(args.number, "number");
    return giteeSendText(env, "PATCH", `/repos/${owner}/${repo}/pulls/${number}`, args);
  },
};

const getPullDetail = {
  name: "get_pull_detail",
  description: "Get a pull request detail",
  inputSchema: schema(
    {
      ...ownerOrRepo,
      number: num("The number of the pull request, must be an integer, not a float"),
    },
    ["owner", "repo", "number"],
  ),
  handler(env, args) {
    const owner = asString(args.owner, "owner");
    const repo = asString(args.repo, "repo");
    const number = toInt(args.number, "number");
    return giteeGetText(env, `/repos/${owner}/${repo}/pulls/${number}`, undefined);
  },
};

const mergePull = {
  name: "merge_pull",
  description: "Merge a pull request",
  inputSchema: schema(
    {
      ...ownerOrRepo,
      number: num("The number of the pull request"),
      merge_method: str("The merge method to use", { ...enums("merge", "squash", "rebase"), default: "merge" }),
      prune_source_branch: bool("Whether to delete the source branch after merging"),
      close_related_issue: bool("Whether to close the related issue after merging"),
      title: str("The title of the merge commit"),
      description: str("The description of the merge commit"),
    },
    ["owner", "repo", "number"],
  ),
  handler(env, args) {
    const owner = asString(args.owner, "owner");
    const repo = asString(args.repo, "repo");
    const number = toInt(args.number, "number");
    return giteeSendVoid(env, "PUT", `/repos/${owner}/${repo}/pulls/${number}/merge`, args);
  },
};

const getDiffFiles = {
  name: "get_diff_files",
  description: "Get a pull request diff files",
  inputSchema: schema(
    {
      ...ownerOrRepo,
      number: num("The number of the pull request, must be an integer, not a float"),
    },
    ["owner", "repo", "number"],
  ),
  handler(env, args) {
    const owner = asString(args.owner, "owner");
    const repo = asString(args.repo, "repo");
    const number = toInt(args.number, "number");
    return giteeGetText(env, `/repos/${owner}/${repo}/pulls/${number}/files`, undefined);
  },
};

const managePullReview = {
  name: "manage_pull_review",
  description:
    "Manage a pull request review (approve or cancel) or test status (test_pass to mark tests passed, test_cancel to reset test status)",
  inputSchema: schema(
    {
      action: str(
        "Action to perform: approve (submit approval), cancel (reset review status), test_pass (mark the pull request tests as passed), or test_cancel (reset test status)",
        enums("approve", "cancel", "test_pass", "test_cancel"),
      ),
      ...ownerOrRepo,
      number: num("The number of the pull request, must be an integer, not a float"),
      force: bool("Whether to force approve or force tests to pass (only for administrators, valid when action=approve or action=test_pass)", {
        default: false,
      }),
      reset_all: bool("Whether to reset all reviewers or testers (only for administrators, valid when action=cancel or action=test_cancel)", {
        default: false,
      }),
    },
    ["action", "owner", "repo", "number"],
  ),
  handler(env, args) {
    const owner = asString(args.owner, "owner");
    const repo = asString(args.repo, "repo");
    const number = toInt(args.number, "number");
    const base = `/repos/${owner}/${repo}/pulls/${number}`;
    switch (args.action) {
      case "approve":
        return giteeSendVoid(env, "POST", `${base}/review`, args);
      case "cancel":
        return giteeSendVoid(env, "PATCH", `${base}/assignees`, args);
      case "test_pass":
        return giteeSendVoid(env, "POST", `${base}/test`, args);
      case "test_cancel":
        return giteeSendVoid(env, "PATCH", `${base}/testers`, args);
      default:
        throw new GiteeError("param", "invalid action: must be approve, cancel, test_pass or test_cancel");
    }
  },
};

// ---------------------------------------------------------------------------
// Comment tools (unified for issues and pull requests)
// ---------------------------------------------------------------------------

const createComment = {
  name: "create_comment",
  description: "Create a comment on an issue or pull request",
  inputSchema: schema(
    {
      resource_type: str("Resource type: issue or pull", enums("issue", "pull")),
      ...ownerOrRepo,
      number: str("Issue or pull request number (case sensitive, no # prefix needed)"),
      body: str("The contents of the comment"),
    },
    ["resource_type", "owner", "repo", "number", "body"],
  ),
  handler(env, args) {
    const owner = asString(args.owner, "owner");
    const repo = asString(args.repo, "repo");
    const number = asString(args.number, "number");
    let path;
    switch (args.resource_type) {
      case "issue":
        path = `/repos/${owner}/${repo}/issues/${number}/comments`;
        break;
      case "pull":
        path = `/repos/${owner}/${repo}/pulls/${number}/comments`;
        break;
      default:
        throw new GiteeError("param", "invalid resource_type: must be issue or pull");
    }
    return giteeSendText(env, "POST", path, args);
  },
};

const listComments = {
  name: "list_comments",
  description: "List all comments for an issue or pull request",
  inputSchema: schema(
    {
      resource_type: str("Resource type: issue or pull", enums("issue", "pull")),
      ...ownerOrRepo,
      number: str("Issue or pull request number (case sensitive, no # prefix needed)"),
      since: str("Only comments updated at or after this time in ISO 8601 format: YYYY-MM-DDTHH:MM:SSZ"),
      page: num("Current page number", { default: 1 }),
      per_page: num("Number of results per page, maximum 100", { default: 20 }),
      order: str("Sort direction: asc (default) or desc", { default: "asc" }),
    },
    ["resource_type", "owner", "repo", "number"],
  ),
  handler(env, args) {
    const owner = asString(args.owner, "owner");
    const repo = asString(args.repo, "repo");
    const number = asString(args.number, "number");
    let path;
    switch (args.resource_type) {
      case "issue":
        path = `/repos/${owner}/${repo}/issues/${number}/comments`;
        break;
      case "pull":
        path = `/repos/${owner}/${repo}/pulls/${number}/comments`;
        break;
      default:
        throw new GiteeError("param", "invalid resource_type: must be issue or pull");
    }
    // Only these four query params are forwarded, same as the Go handler.
    const query = {};
    if (typeof args.since === "string" && args.since !== "") query.since = args.since;
    if (args.page !== undefined) query.page = args.page;
    if (args.per_page !== undefined) query.per_page = args.per_page;
    if (typeof args.order === "string" && args.order !== "") query.order = args.order;
    return giteeGetText(env, path, query);
  },
};

// ---------------------------------------------------------------------------
// Issue tools
// ---------------------------------------------------------------------------

const issueProps = {
  title: str("The title of the issue"),
  body: str("The description of the issue"),
  issue_type: str("Enterprise custom task type, non-enterprise users must consider it as 'task'"),
  assignee: str("The personal space address of the issue assignee"),
  collaborators: str("The personal space addresses of issue collaborators, separated by commas"),
  milestone: str("The milestone number"),
  labels: str(
    "Comma-separated labels, name requirements are between 2-20 in length and non-special characters. Example: bug,performance",
  ),
  program: str("Project ID"),
  security_hole: bool("Set as a private issue (default is false)", { default: false }),
};

const createIssue = {
  name: "create_issue",
  description: "Create an issue",
  inputSchema: schema(
    {
      ...ownerOrRepo,
      ...issueProps,
    },
    ["owner", "repo", "title"],
  ),
  handler(env, args) {
    const owner = asString(args.owner, "owner");
    const repo = asString(args.repo, "repo");
    // NOTE: the upstream Go handler builds "/repos/{owner}/issues" (repo is
    // missing there). Gitee's create-issue endpoint is
    // POST /repos/{owner}/{repo}/issues, so the repo path segment is included.
    return giteeSendText(env, "POST", `/repos/${owner}/${repo}/issues`, args);
  },
};

const updateIssue = {
  name: "update_issue",
  description: "Update an issue",
  inputSchema: schema(
    {
      number: str("The number of the issue"),
      state: str("The state of the issue", enums("open", "progressing", "closed")),
      ...ownerOrRepo,
      ...issueProps,
    },
    // Mirrors upstream BasicOptions + BasicIssueOptions (title is marked
    // required by the shared issue options in the Go source).
    ["owner", "repo", "title", "number"],
  ),
  handler(env, args) {
    const owner = asString(args.owner, "owner");
    const repo = asString(args.repo, "repo");
    const number = asString(args.number, "number");
    // NOTE: upstream Go handler builds "/repos/{owner}/issues/{number}"
    // without the repo segment; include repo for the real Gitee endpoint.
    return giteeSendText(env, "PATCH", `/repos/${owner}/${repo}/issues/${number}`, args);
  },
};

const getRepoIssueDetail = {
  name: "get_repo_issue_detail",
  description: "Get the detail of an issue",
  inputSchema: schema(
    {
      number: str("Issue number (case sensitive, no # prefix needed)"),
      ...ownerOrRepo,
    },
    ["number", "owner", "repo"],
  ),
  handler(env, args) {
    const owner = asString(args.owner, "owner");
    const repo = asString(args.repo, "repo");
    const number = asString(args.number, "number");
    return giteeGetText(env, `/repos/${owner}/${repo}/issues/${number}`, undefined);
  },
};

const listRepoIssues = {
  name: "list_repo_issues",
  description: "List all issues in a repository",
  inputSchema: schema(
    {
      state: str("Issue state: open, progressing, closed, rejected", enums("open", "progressing", "closed", "rejected", "all")),
      sort: str("Sort field: creation time (created), update time (updated). Default: created", enums("created", "updated")),
      direction: str("Sort direction: ascending (asc) or descending (desc)", enums("asc", "desc")),
      since: str("Start update time in ISO 8601 format"),
      schedule: str("Planned start date in format: 2006-01-02T15:04:05Z"),
      deadline: str("Planned completion date in format: 2006-01-02T15:04:05Z"),
      created_at: str("Issue creation time in format: 2006-01-02T15:04:05Z"),
      finished_at: str("Issue completion time in format: 2006-01-02T15:04:05Z"),
      filter: str(
        "Filter parameter: assigned to authorized user (assigned), created by authorized user (created), all issues involving authorized user (all). Default: assigned",
        enums("assigned", "created", "all"),
      ),
      labels: str("Comma-separated labels. Example: bug,performance"),
      page: num("Current page number", { default: 1 }),
      per_page: num("Number of items per page, maximum 100", { default: 20 }),
      q: str("Search keywords"),
      owner: str("Repository owner's namespace (enterprise, organization or personal path)"),
      repo: str("Repository path"),
    },
    ["owner", "repo"],
  ),
  handler(env, args) {
    const owner = asString(args.owner, "owner");
    const repo = asString(args.repo, "repo");
    return giteeGetText(env, `/repos/${owner}/${repo}/issues`, args);
  },
};

// ---------------------------------------------------------------------------
// Notification tools
// ---------------------------------------------------------------------------

const listUserNotifications = {
  name: "list_user_notifications",
  description: "List all notifications for authorized user",
  inputSchema: schema({
    unread: bool("Only list unread notifications", { default: false }),
    participating: bool("Only list notifications where the user is directly participating or mentioned", {
      default: false,
    }),
    type: str("Filter notifications of a specified type, all: all, event: event notification, referer: @ notification", {
      ...enums("all", "event", "referer"),
      default: "all",
    }),
    since: str("Only list notifications updated after the given time, requiring the time format to be ISO 8601"),
    before: str("Only list notifications updated before the given time, requiring the time format to be ISO 8601"),
    page: num("Page number", { default: 1 }),
    per_page: num("Number of results per page", { default: 20 }),
  }),
  handler: (env, args) => giteeGetText(env, "/notifications/threads", args),
};

// ---------------------------------------------------------------------------
// User tools
// ---------------------------------------------------------------------------

const getUserInfo = {
  name: "get_user_info",
  description: "This is a tool from the gitee MCP server.\nGet information about the authenticated user",
  inputSchema: schema({}),
  handler: (env) => giteeGetText(env, "/user", undefined),
};

const searchUsers = {
  name: "search_users",
  description: "Search users on Gitee",
  inputSchema: schema(
    {
      q: str("Search keywords"),
      page: num("Page number", { default: 1 }),
      per_page: num("Number of results per page", { default: 20 }),
    },
    ["q"],
  ),
  handler: (env, args) => giteeGetText(env, "/search/users", args, { skipAuth: true }),
};

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export const tools = [
  // Repository
  listUserRepos,
  getFileContent,
  searchFilesByContent,
  createRepo,
  createRelease,
  listReleases,
  searchOpenSourceRepositories,
  forkRepository,
  compareBranchesTags,
  // Pulls
  listRepoPulls,
  createPull,
  updatePull,
  getPullDetail,
  mergePull,
  getDiffFiles,
  managePullReview,
  // Comments
  createComment,
  listComments,
  // Issues
  createIssue,
  updateIssue,
  getRepoIssueDetail,
  listRepoIssues,
  // Notifications
  listUserNotifications,
  // Users
  getUserInfo,
  searchUsers,
];

const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));

function parseList(value) {
  if (typeof value !== "string") return [];
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Tools exposed for this deployment, following the Go server's rules:
 *   - ENABLED_TOOLSETS non-empty → only those tools (takes precedence).
 *   - otherwise DISABLED_TOOLSETS removes the listed tools.
 */
export function getEnabledTools(env) {
  const enabled = parseList(env.ENABLED_TOOLSETS);
  if (enabled.length > 0) {
    const allowed = new Set(enabled);
    return tools.filter((tool) => allowed.has(tool.name));
  }
  const disabled = new Set(parseList(env.DISABLED_TOOLSETS));
  if (disabled.size > 0) {
    return tools.filter((tool) => !disabled.has(tool.name));
  }
  return tools;
}

export function getTool(name) {
  return toolsByName.get(name);
}
