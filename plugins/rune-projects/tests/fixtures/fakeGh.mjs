/**
 * 假 gh：按参数返回写死的 GitHub 响应，并把每次调用（参数与 stdin）追加到 FAKE_GH_LOG 指向的文件。
 * 供部署运维的测试与面板预览使用，不访问网络。经 RUNE_PROJECTS_GH_CMD 注入：
 *   RUNE_PROJECTS_GH_CMD="\"<node>\" \"<本文件>\""
 */
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
let stdin = "";
if (!process.stdin.isTTY) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  stdin = Buffer.concat(chunks).toString("utf8");
}
if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, `${JSON.stringify({ args, stdin })}\n`);

function fail(status, message, path) {
  process.stderr.write(`gh: HTTP ${status}: ${message} (https://api.github.com/${path ?? ""})\n`);
  process.exit(1);
}

const REPO = "repos/acme/widgets";

const WORKFLOW_YAML = `name: Build and Deploy Docker Image

on:
  push:
    branches:
      - deploy
      - dev-deploy-to-test
  workflow_dispatch:
    inputs:
      service:
        description: 要部署的服务
        required: true
        type: choice
        options:
          - api
          - web
      dry_run:
        type: boolean
        default: false

jobs:
  build-and-deploy:
    runs-on: ubuntu-latest
    environment: \${{ (github.ref_name == 'deploy' && 'prod') || (github.ref_name == 'dev-deploy-to-test' && 'staging') }}
    steps:
      - name: Checkout
        uses: actions/checkout@v4
      - name: Login to registry
        run: |
          echo "\${{ secrets.ALIYUN_PASSWORD }}" | docker login --username "\${{ vars.ALIYUN_USERNAME }}" --password-stdin \${{ vars.ALIYUN_REGISTRY }}
      - name: Deploy API
        if: matrix.service == 'api'
        run: |
          ssh "\${{ secrets.DEPLOY_USER }}@\${{ vars.DEPLOY_HOST }}" "deploy \${{ matrix.service }}"
          case "\${{ matrix.service }}" in
            api) API_KEY=\${{ secrets.SERVICE_TOKEN }} ;;
          esac
`;

const LINT_YAML = `name: Lint

on:
  push:
    branches: [main]
  pull_request:

jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - run: echo "\${{ secrets.LINT_TOKEN }}"
`;

const BRANCHES = ["main", "dev", "dev-deploy-to-test", "deploy", "feature/conflict"];
const shaOf = (name) => (String(name.length).repeat(2) + "0".repeat(40)).slice(0, 40);

const WORKFLOWS = [
  { id: 11, name: "Build & Deploy", path: ".github/workflows/build-docker.yml", state: "active" },
  { id: 12, name: "Lint", path: ".github/workflows/lint.yml", state: "active" },
];

const RUNS = [
  {
    id: 101,
    name: "Build & Deploy",
    display_title: "feat: 邀请码",
    status: "in_progress",
    conclusion: null,
    event: "push",
    head_branch: "deploy",
    head_sha: "abc1234567890abcdef1234567890abcdef12",
    run_number: 42,
    created_at: "2026-12-15T01:00:00Z",
    updated_at: "2026-12-15T01:03:00Z",
    html_url: "https://github.com/acme/widgets/actions/runs/101",
  },
  {
    id: 100,
    name: "Build & Deploy",
    display_title: "fix: 登录态丢失",
    status: "completed",
    conclusion: "success",
    event: "push",
    head_branch: "dev-deploy-to-test",
    head_sha: "def1234567890abcdef1234567890abcdef12",
    run_number: 41,
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:06:00Z",
    html_url: "https://github.com/acme/widgets/actions/runs/100",
  },
  {
    id: 99,
    name: "Lint",
    display_title: "chore: 依赖升级",
    status: "completed",
    conclusion: "failure",
    event: "pull_request",
    head_branch: "dev",
    head_sha: "fed1234567890abcdef1234567890abcdef12",
    run_number: 120,
    created_at: "2026-12-13T12:00:00Z",
    updated_at: "2026-12-13T12:01:00Z",
    html_url: "https://github.com/acme/widgets/actions/runs/99",
  },
];

const JOBS = {
  101: [
    {
      id: 7,
      name: "build-and-deploy (api)",
      status: "in_progress",
      conclusion: null,
      started_at: "2026-12-15T01:00:30Z",
      completed_at: null,
      steps: [
        { number: 1, name: "Checkout", status: "completed", conclusion: "success" },
        { number: 2, name: "Login to registry", status: "completed", conclusion: "success" },
        { number: 3, name: "Deploy API", status: "in_progress", conclusion: null },
      ],
    },
    {
      id: 8,
      name: "build-and-deploy (web)",
      status: "queued",
      conclusion: null,
      started_at: null,
      completed_at: null,
      steps: [],
    },
  ],
  100: [
    {
      id: 5,
      name: "build-and-deploy (api)",
      status: "completed",
      conclusion: "success",
      started_at: "2026-12-14T09:00:30Z",
      completed_at: "2026-12-14T09:05:00Z",
      steps: [{ number: 1, name: "Checkout", status: "completed", conclusion: "success" }],
    },
  ],
};

const JOB_LOGS = {
  7: "2026-12-15T01:00:31Z Checkout ok\n2026-12-15T01:01:02Z docker build: building image\n2026-12-15T01:02:10Z deploy api: connecting\n",
  5: "2026-12-14T09:00:31Z Checkout ok\n2026-12-14T09:04:50Z deploy done\n",
};

const SECRETS = ["ALIYUN_PASSWORD", "DEPLOY_USER", "CONFIG_TOKEN"].map((name) => ({
  name,
  updated_at: "2026-12-01T00:00:00Z",
}));

const VARIABLES = [
  { name: "ALIYUN_REGISTRY", value: "registry.cn-hangzhou.aliyuncs.com", updated_at: "2026-12-01T00:00:00Z" },
  { name: "DEPLOY_HOST", value: "1.2.3.4", updated_at: "2026-12-01T00:00:00Z" },
];

const COMPARE = {
  "deploy...dev-deploy-to-test": { status: "ahead", ahead_by: 2, behind_by: 0 },
  "dev-deploy-to-test...dev": { status: "diverged", ahead_by: 1, behind_by: 1 },
  "main...dev-deploy-to-test": { status: "identical", ahead_by: 0, behind_by: 0 },
  "deploy...feature/conflict": { status: "diverged", ahead_by: 1, behind_by: 1 },
};

const commit = (index) => ({
  sha: `c${index}0000000000000000000000000000000000000`,
  commit: {
    message: `feat: 提交 ${index}\n\n带正文`,
    author: { name: "Dev Lin", date: "2026-12-14T0" + index + ":00:00Z" },
  },
});

function compareView(base, head) {
  if (!BRANCHES.includes(base) || !BRANCHES.includes(head)) return fail(404, "Not Found", "compare");
  const preset = COMPARE[`${base}...${head}`];
  if (!preset) return { status: "behind", ahead_by: 0, behind_by: 1, commits: [] };
  const count = preset.ahead_by;
  return { ...preset, total_commits: count, commits: Array.from({ length: count }, (_, index) => commit(index + 1)) };
}

const json = (value) => `${JSON.stringify(value)}\n`;

function respond() {
  if (args[0] === "--version") return "gh version 9.9.9 (fake)\n";
  if (args[0] === "secret" && args[1] === "set") return "";
  if (args[0] !== "api") throw new Error(`fake gh: 意外的命令 ${args.join(" ")}`);
  const method = args.includes("-X") ? args[args.indexOf("-X") + 1] : "GET";
  const [path = "", query = ""] = args[1].split("?");
  const params = new URLSearchParams(query);
  const body = args.includes("--input") ? JSON.parse(stdin || "null") : null;
  const notFound = () => fail(404, "Not Found", path);

  if (path === REPO) {
    return json({
      full_name: "acme/widgets",
      html_url: "https://github.com/acme/widgets",
      default_branch: "main",
      private: false,
    });
  }
  if (path === `${REPO}/branches`) {
    // 与真实接口一致：直接返回数组
    return json(
      BRANCHES.map((name) => ({
        name,
        commit: { sha: shaOf(name) },
        protected: name === "deploy",
      })),
    );
  }
  const branch = path.match(/^repos\/acme\/widgets\/branches\/(.+)$/);
  if (branch) {
    if (!BRANCHES.includes(branch[1])) notFound();
    return json({ name: branch[1], commit: { sha: shaOf(branch[1]) } });
  }
  const compared = path.match(/^repos\/acme\/widgets\/compare\/(.+)\.\.\.(.+)$/);
  if (compared) return json(compareView(compared[1], compared[2]));
  if (path === `${REPO}/merges`) {
    if (body?.base === "deploy" && body?.head === "feature/conflict") fail(409, "Merge conflict", path);
    return json({ sha: "merge0000000000000000000000000000000000000", merged: true, message: "Merge successful" });
  }
  const ref = path.match(/^repos\/acme\/widgets\/git\/refs(\/heads\/(.+))?$/);
  if (ref) {
    if (method === "POST") {
      if (BRANCHES.includes(body?.ref?.replace("refs/heads/", ""))) fail(422, "Reference already exists", path);
      return json({ ref: body?.ref, object: { sha: body?.sha } });
    }
    if (!BRANCHES.includes(ref[2] ?? "")) notFound();
    return json({ ref: `refs/heads/${ref[2]}`, object: { sha: body?.sha } });
  }
  if (path === `${REPO}/actions/workflows`) return json({ total_count: WORKFLOWS.length, workflows: WORKFLOWS });
  const contents = path.match(/^repos\/acme\/widgets\/contents\/(.+)$/);
  if (contents) {
    const text = contents[1] === ".github/workflows/build-docker.yml" ? WORKFLOW_YAML : contents[1] === ".github/workflows/lint.yml" ? LINT_YAML : null;
    if (!text) notFound();
    return json({ type: "file", encoding: "base64", content: Buffer.from(text, "utf8").toString("base64") });
  }
  if (path === `${REPO}/actions/runs`) {
    const runs = RUNS.filter(
      (run) =>
        (!params.get("branch") || run.head_branch === params.get("branch")) &&
        (!params.get("workflow_id") || run.name === WORKFLOWS.find((item) => String(item.id) === params.get("workflow_id"))?.name),
    ).slice(0, Number(params.get("per_page") ?? 30));
    return json({ total_count: runs.length, workflow_runs: runs });
  }
  const dispatch = path.match(/^repos\/acme\/widgets\/actions\/workflows\/(\d+)\/dispatches$/);
  if (dispatch) return "";
  const runAction = path.match(/^repos\/acme\/widgets\/actions\/runs\/(\d+)(\/jobs|\/cancel|\/rerun)$/);
  if (runAction) {
    const run = RUNS.find((item) => item.id === Number(runAction[1]));
    if (!run) notFound();
    if (runAction[2] === "/jobs") return json({ total_count: (JOBS[run.id] ?? []).length, jobs: JOBS[run.id] ?? [] });
    return "";
  }
  const jobLog = path.match(/^repos\/acme\/widgets\/actions\/jobs\/(\d+)\/logs$/);
  if (jobLog) {
    const log = JOB_LOGS[jobLog[1]];
    if (!log) fail(404, "Logs not found", path);
    return log;
  }
  if (path === `${REPO}/environments`) return json({ total_count: 2, environments: [{ name: "production" }, { name: "staging" }] });
  const environment = path.match(/^repos\/acme\/widgets\/environments\/([^/]+)(\/secrets(\/(.+))?|\/variables(\/(.+))?)?$/);
  if (environment) {
    const name = decodeURIComponent(environment[1]);
    if (environment[2] && !["production", "staging", "prod"].includes(name)) notFound();
    if (method === "PUT" && !environment[2]) return json({ name, url: `https://api.github.com/repos/acme/widgets/environments/${name}` });
    if (method === "DELETE" && !environment[2]) return "";
    if (environment[2]?.startsWith("/secrets")) {
      if (method === "DELETE") return "";
      return json({ total_count: SECRETS.length, secrets: SECRETS });
    }
    if (environment[2]?.startsWith("/variables")) {
      if (method === "POST") {
        if (VARIABLES.some((item) => item.name === body?.name)) fail(409, "Variable already exists", path);
        return json({ name: body?.name, value: body?.value, updated_at: "2026-12-15T00:00:00Z" });
      }
      if (method === "PATCH") return json({ name: decodeURIComponent(environment[5]), value: body?.value, updated_at: "2026-12-15T00:00:00Z" });
      if (method === "DELETE") return "";
      return json({ total_count: VARIABLES.length, variables: VARIABLES });
    }
  }
  return notFound();
}

process.stdout.write(respond());
