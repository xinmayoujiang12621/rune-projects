import assert from "node:assert/strict";
import test from "node:test";
import { parseWorkflowConfig, parseWorkflowDispatchInputs } from "../src/node/core/workflow.ts";

// YAML 里的 ${{ }} 会被模板字符串当成插值，样例一律用逐行字符串拼接
const lines = (...items: string[]): string => items.join("\n");

const SAMPLE_YAML = lines(
  "name: Build and Deploy Docker Image",
  "",
  "on:",
  "  push:",
  "    branches:",
  "      - deploy",
  "      - dev-deploy-to-test",
  "  workflow_dispatch:",
  "",
  "jobs:",
  "  build-and-deploy:",
  "    runs-on: ubuntu-latest",
  "    environment: ${{ (github.ref_name == 'deploy' && 'prod') || (github.ref_name == 'dev-deploy-to-test' && 'staging') }}",
  "    steps:",
  "      - name: Checkout",
  "        uses: actions/checkout@v4",
  "      - name: Login to registry",
  '        run: echo "${{ secrets.ALIYUN_PASSWORD }}" | docker login --username "${{ vars.ALIYUN_USERNAME }}" --password-stdin ${{ vars.ALIYUN_REGISTRY }}',
  "      - name: Deploy API",
  "        if: matrix.service == 'api'",
  "        run: |",
  '          ssh "${{ secrets.DEPLOY_USER }}@${{ vars.DEPLOY_HOST }}" "deploy ${{ matrix.service }}"',
  '          case "${{ matrix.service }}" in',
  "            api) API_KEY=${{ secrets.SERVICE_TOKEN }} ;;",
  "          esac",
  "      - name: Deploy Web",
  "        if: matrix.service == 'web'",
  "        run: |",
  '          ssh "${{ secrets.DEPLOY_USER }}@${{ vars.DEPLOY_HOST }}" "deploy ${{ matrix.service }}"',
  '          case "${{ matrix.service }}" in',
  "            web) WEB_KEY=${{ secrets.SERVICE_TOKEN }} ;;",
  "          esac",
);

test("提取全局 secrets、按服务作用域的 secret 与 variables", () => {
  const result = parseWorkflowConfig(SAMPLE_YAML);
  assert.deepEqual(
    result.secrets.map((secret) => [secret.name, secret.scope]),
    [
      ["ALIYUN_PASSWORD", "global"],
      ["DEPLOY_USER", "global"],
      ["SERVICE_TOKEN", "service"],
    ],
  );
  assert.deepEqual(result.secrets[2]?.services, ["api", "web"]);
  assert.deepEqual(
    result.variables.map((variable) => variable.name),
    ["ALIYUN_REGISTRY", "ALIYUN_USERNAME", "DEPLOY_HOST"],
  );
});

test("解析 environment 表达式里的分支→环境映射", () => {
  const result = parseWorkflowConfig(SAMPLE_YAML);
  const byName = Object.fromEntries(result.environments.map((env) => [env.name, env.branches]));
  assert.deepEqual(byName, { prod: ["deploy"], staging: ["dev-deploy-to-test"] });
  assert.ok(result.environments.every((env) => env.parsed));
});

test("空文本返回三个空数组", () => {
  assert.deepEqual(parseWorkflowConfig(""), { environments: [], secrets: [], variables: [] });
});

test("静态环境名与内联触发分支", () => {
  const result = parseWorkflowConfig(
    lines("on:", "  push:", "    branches: [main]", "jobs:", "  deploy:", "    runs-on: ubuntu-latest", "    environment: production", "    steps:", '      - run: echo "${{ secrets.TOKEN }}"'),
  );
  assert.deepEqual(result.environments, [{ name: "production", branches: ["main"], parsed: true }]);
  assert.deepEqual(result.secrets, [{ name: "TOKEN", scope: "global", services: null }]);
});

test("读不到 environment 时给出未解析标记", () => {
  const result = parseWorkflowConfig("jobs:\n  a:\n    environment: ${{ matrix.env }}\n");
  assert.deepEqual(result.environments, [{ name: "", branches: [], parsed: false }]);
});

/* ---------------- workflow_dispatch 输入定义 ---------------- */

const DISPATCH_YAML = lines(
  "name: Deploy",
  "on:",
  "  push:",
  "    branches:",
  "      - deploy",
  "  workflow_dispatch:",
  "    inputs:",
  "      service:",
  "        description: 要部署的服务 # 行尾注释",
  "        required: true",
  "        type: choice",
  "        options:",
  "          - api",
  "          - web",
  "      dry_run:",
  "        type: boolean",
  "        default: false",
  "      retries:",
  "        type: number",
  "        default: 2",
  "      note:",
  '        description: "默认值: 带冒号"',
  "",
  "env:",
  "  REGISTRY: ${{ vars.REGISTRY }}",
  "",
  "jobs:",
  "  deploy:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: |",
  '          echo "${{ secrets.TOKEN }}"',
  "          multi line",
  "        if: ${{ always() }}",
);

test("读 workflow_dispatch 的输入定义：必填、类型、选项、默认值", () => {
  const result = parseWorkflowDispatchInputs(DISPATCH_YAML);
  assert.equal(result.dispatchable, true);
  assert.deepEqual(result.inputs, [
    { name: "service", description: "要部署的服务", required: true, default: "", type: "choice", options: ["api", "web"] },
    { name: "dry_run", description: "", required: false, default: "false", type: "boolean", options: [] },
    { name: "retries", description: "", required: false, default: "2", type: "number", options: [] },
    { name: "note", description: "默认值: 带冒号", required: false, default: "", type: "string", options: [] },
  ]);
});

test("没有 workflow_dispatch 触发器时 dispatchable=false", () => {
  assert.deepEqual(parseWorkflowDispatchInputs("on:\n  push:\n    branches: [main]\n"), { dispatchable: false, inputs: [] });
  assert.deepEqual(parseWorkflowDispatchInputs("on: [push, workflow_dispatch]\n"), { dispatchable: true, inputs: [] });
  assert.deepEqual(parseWorkflowDispatchInputs(""), { dispatchable: false, inputs: [] });
});
