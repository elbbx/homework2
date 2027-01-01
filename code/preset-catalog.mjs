// Pure preset definitions. Display metadata is never part of a run configuration.
// Each load creates a fresh, validated draft; persisted runs retain their original config.
import { dualReviewTemplate } from './custom-config.mjs';
import { defaultWorkflowConfig, validateWorkflowConfig } from './workflow-config.mjs';
import { acceptanceCases, oraclePlan, oracleImplementation, oracleReview } from './acceptance-prompts.mjs';

export const DEFAULT_PRESET_ID = 'standard';

const requirementsPrompt =
  '严格依据原始 task 整理范围内/范围外、输入输出、数据约束、异常与边界。功能编号 F01、F02……；对应可判断验收编号 A01、A02……。区分已明确要求、合理默认、未决事项，不编造背景或已取得的用户确认。不提前设计实现、不输出源码。' + acceptanceCases;
const designPrompt =
  '依据可见需求及 F/A 编号设计最小可运行方案。用户指定语言和框架优先，未指定且适合小工具时优先标准库。输出模块及文件路径、接口、参数、状态和数据结构、不变量、异常处理、依赖与实际入口、需求到模块映射。不要引用未收到的测试规划，不声称运行过代码。' + acceptanceCases;
const testplanPrompt =
  '只依据 task 与 requirements，独立输出黑盒验收矩阵：Fxx/Axx、前置条件、输入、操作、预期结果/状态、副作用。包含非法输入、边界、回归反例及涉及持久化时的恢复用例。并行的 design 不在本节点输入中，不虚构内部接口、不声称执行测试、不产生需要单独拼装的工程文件。' + oraclePlan;
const deliveryPrompt =
  '按照需求、设计与可见验收计划，只在本节点交付完整当前版本的最小可运行工程。所有必要源码、测试、README、依赖和文本配置集中输出。每个文件独立具名围栏，例如 python src/main.py、toml config/settings.toml、markdown README.md；README 内有短围栏时用更长的外层围栏。说明入口、依赖、实际运行与测试命令、F/A 对应验证。收到 previousOutput 和 feedback 时逐项修复有证据的问题，保留其他行为、文件和目录；不要只输出差异或省略未改文件。不得声称已运行、编译或测试。关键假设及缺失材料明确标识。' + oracleImplementation;
const decisionPrompt =
  '仅做静态审查；无执行环境，不得把模型判断当作真实测试通过。只拒绝有证据的阻断问题。每条 issues 写“需求/验收ID｜文件或位置｜实际与预期差异｜可验证修复标准”，不因个人风格反复否决。严格返回 {"approved":true,"issues":[]} 或 {"approved":false,"issues":["具体问题"]}。';
const reviewPrompt =
  '核对 F/A 编号、业务规则和边界、接口、不变量、实际文件清单、运行命令、测试覆盖及交付完整性。' + oracleReview + decisionPrompt;

const regular = (id, name, role, prompt, dependsOn = [], context = 'all') =>
  ({ id, name, role, type: 'agent', prompt, dependsOn, context });
const reviewer = (id, name, role, prompt, dependsOn, retryTarget) =>
  ({ id, name, role, type: 'review', prompt, dependsOn, retryTarget, maxRounds: 2, context: 'all' });
const production = (nodes) => ({ kind: 'custom', forceRevisionDemo: false, nodes });

function standardPlanning() {
  return [
    regular('requirements', '需求与验收', '需求 Agent · 需求分析', requirementsPrompt),
    regular('design', '独立架构设计', '设计 Agent · 架构设计', designPrompt, ['requirements'], 'direct'),
    regular('testplan', '黑盒测试规划', '设计 Agent · 测试规划', testplanPrompt, ['requirements'], 'direct'),
    regular('code', '完整工程编码', '编码 Agent · 完整交付', deliveryPrompt, ['design', 'testplan']),
  ];
}

function standard() {
  return production([
    ...standardPlanning(),
    reviewer('review', '验收审查', '设计 Agent · 验收审查', reviewPrompt, ['code'], 'code'),
  ]);
}
function quick() {
  return production([
    regular('requirements', '需求与验收', '需求 Agent · 需求分析', requirementsPrompt),
    regular('design', '简明设计', '设计 Agent · 架构设计',
      designPrompt + ' 本流程没有独立测试规划节点，请简要列验收方法及关键边界。' + oraclePlan, ['requirements'], 'direct'),
    regular('code', '完整代码生成', '编码 Agent · 完整交付',
      deliveryPrompt + ' 本流程不做自动审查，提供最低限度可运行验收示例。', ['design']),
  ]);
}
function assured() {
  return production([
    ...standardPlanning(),
    reviewer('features', '功能一致性审查', '设计 Agent · 功能审查',
      '检查 F/A 覆盖、需求遗漏、计算与状态转移、数据不变量、非法输入及业务回归反例。聚焦实际行为正确性，不以命名或风格为阻断条件。' + oracleReview + decisionPrompt,
      ['code'], 'code'),
    reviewer('quality', '交付质量审查', '设计 Agent · 交付审查',
      '检查模块引用、接口一致性、具名文件及文本配置的完整性、入口与运行命令、错误处理、关键测试覆盖和可重复交付。聚焦工程交付，不重复功能审查的业务清单；也必须核查测试断言的正确性。' + oracleReview + decisionPrompt,
      ['code'], 'code'),
  ]);
}
function planOnly() {
  return production([
    regular('requirements', '需求与验收', '需求 Agent · 需求分析', requirementsPrompt),
    regular('design', '设计方案与验收矩阵', '设计 Agent · 方案设计',
      designPrompt + ' 交付具名 markdown 设计方案.md：目标与非目标、接口、数据模型、不变量、流程、风险、实施步骤、F/A 验收矩阵和未决事项。若收到上一版和反馈，修订方案而非生成代码。不得承诺开发已完成，也不假装系统能自动等待用户补充。' + oraclePlan, ['requirements']),
    reviewer('plan_review', '方案静态评审', '设计 Agent · 方案审查',
      '只评审设计方案与原任务/需求之间的范围、接口矛盾、业务约束、风险处理和验收可判定性。不要求源码或编译结果；缺失的用户决定明确列出，不能假称已得到确认。根据原始规则独立逐例核对验收预期及完整结果，尤其多项输入和边界；不要引用不存在的实现输出。' + decisionPrompt,
      ['design'], 'design'),
  ]);
}
function repair() {
  return production([
    regular('scope', '修复范围与验收', '需求 Agent · 修复范围',
      '从 task 中提取用户真实提供的源码、报错、实际与预期行为、允许变更的边界和必须保留的接口/行为。编号 F01…、A01…，区分材料事实、推断、缺少文件。原始 task 是唯一源码来源，不能读取用户本机工程或假设未提供内容。' + acceptanceCases),
    regular('diagnosis', '根因分析', '设计 Agent · 故障诊断',
      '依据实际 task 与 scope 定位可归因的根因、证据位置、最小可验证复现与修复范围。区分事实和假设；不虚构缺失文件或声称已执行调试。没有足够代码时列明需补充材料。根据原始规则区分实现缺陷与错误断言、环境故障，不因测试失败一律改实现。', ['scope'], 'direct'),
    regular('regression_plan', '回归测试规划', '设计 Agent · 回归规划',
      '依据原 task 与 scope 独立列 F/A 对应原问题红灯、新版预期绿灯、相邻功能/API/数据格式不退化、异常输入/边界与可实际运行命令。并行 diagnosis 不在输入中，不伪造诊断或已执行结果。保护既有正确测试。' + oraclePlan, ['scope'], 'direct'),
    regular('code', '定向最小修复', '编码 Agent · 完整修复',
      '只对 task 中实际提供的相关源码做有根因证据的最小变更，保留原接口、数据格式、目录和未受影响逻辑。' + deliveryPrompt +
      ' 不擅自生成缺失文件或声称已修改用户本机。若材料不足以交付完整相关项目，只给明确修改建议和待提供清单，不把其伪装成可运行完整工程。', ['diagnosis', 'regression_plan']),
    reviewer('verification', '修复静态复核', '设计 Agent · 修复复核',
      '核对原问题根因、修改边界、接口与原行为保护、独立回归计划、完整实际供给源码及测试命令。缺少必要源材料致无法交付时明确拒绝并指出缺失；不凭猜测认定修复或测试已通过。' + oracleReview + decisionPrompt,
      ['code'], 'code'),
  ]);
}
const legacySequential = () => ({
  parallelPlanning: false, reviewEnabled: false, maxRounds: 1, forceRevisionDemo: false, agentPrompts: {},
});

const entries = [
  [{ id: 'standard', title: '标准开发（推荐默认）', group: 'production', nodeCount: 5, firstCalls: 5, maxCalls: 7, deliverable: 'code',
    purpose: '架构与黑盒测试规划并行、完整工程与单项静态审查；适合一般中小型项目。', output: '完整工程、测试及 README' }, standard],
  [{ id: 'quick', title: '快速生成', group: 'production', nodeCount: 3, firstCalls: 3, maxCalls: 3, deliverable: 'code',
    purpose: '明确、低风险、小型脚本；无自动审查或返工，须独立运行验证。', output: '完整代码与最低验收示例' }, quick],
  [{ id: 'assured', title: '高保障开发／双审查', group: 'production', nodeCount: 6, firstCalls: 6, maxCalls: 9, deliverable: 'code',
    purpose: '独立架构与测试规划、并行功能与交付审查；适合多文件、复杂规则和持久化。', output: '完整工程、测试及 README' }, assured],
  [{ id: 'plan', title: '仅方案与需求评审', group: 'production', nodeCount: 3, firstCalls: 3, maxCalls: 5, deliverable: 'design',
    purpose: '开发前打磨方案和验收；只交付设计文档，不开发或运行软件。', output: '设计方案与验收矩阵（非源码）' }, planOnly],
  [{ id: 'repair', title: '已有代码定向修复', group: 'production', nodeCount: 5, firstCalls: 5, maxCalls: 7, deliverable: 'code',
    purpose: '根据任务内已提供的小范围相关源码与报错修复并保护原行为；不读取本机文件，材料不足不虚构工程。', output: '完整相关修复工程与回归测试' }, repair],
  [{ id: 'legacy-enhanced', title: '教学：原内置增强', group: 'teaching', nodeCount: 5, firstCalls: 5, maxCalls: 7, deliverable: 'code',
    purpose: '原内置增强、并行和有界审查；离线可下载固定 todo.py，可启用首轮拒绝演示。', output: '原内置工程；离线固定示例' }, () => structuredClone(defaultWorkflowConfig)],
  [{ id: 'legacy-sequential', title: '教学：原内置顺序', group: 'teaching', nodeCount: 3, firstCalls: 3, maxCalls: 3, deliverable: 'code',
    purpose: '原内置顺序，无审查；离线可下载固定 todo.py。', output: '原内置工程；离线固定示例' }, legacySequential],
  [{ id: 'legacy-dual', title: '教学：原四节点双审查', group: 'teaching', nodeCount: 4, firstCalls: 4, maxCalls: 7, deliverable: 'code',
    purpose: '原四节点双审查用于意见合并和返工演示；离线强制首轮拒绝，普通节点只生成固定文本。', output: '双审查演示；离线非可执行代码' }, dualReviewTemplate],
];

export const PRESET_CATALOG = Object.freeze(entries.map(([meta]) => Object.freeze(meta)));
const builders = new Map(entries.map(([meta, build]) => [meta.id, build]));

export function createPresetConfig(id) {
  const build = builders.get(id);
  if (!build) throw Error('未找到所选工作流预设');
  return validateWorkflowConfig(build());
}

// A changed or imported configuration remains editable as-is. A matching title
// is display-only, and never establishes the configuration used by the executor.
export function matchPreset(config) {
  if (!config) return null;
  try {
    const key = JSON.stringify(validateWorkflowConfig(config));
    return PRESET_CATALOG.find(({ id }) => JSON.stringify(createPresetConfig(id)) === key) || null;
  } catch {
    return null;
  }
}
