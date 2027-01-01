import { describeTable } from '@verluma/db-comments'

import {
  contextAdoptions,
  contextBuilds,
  contextBuildStages,
  contextChunks,
  contextChunkUnits,
  contextCollections,
  contextCollectionTargets,
  contextDependencies,
  contextDocuments,
  contextDocumentTargets,
  contextEvidenceUnits,
  contextIndexAttempts,
  contextPublications,
  contextRepresentationIds,
  contextRepresentations,
  contextRevisions,
  contextSearchGroups,
  contextSearchChunks,
  contextVectorSpaces,
  contextVectorBatches,
  contextEmbeddings,
  contextWorkspaces,
} from './context-engine.ts'

const workspace = { workspaceId: '所属知识空间 ID' }
const documentKey = { ...workspace, documentId: '空间内的文档 ID' }
const revisionKey = { ...documentKey, revisionId: '文档内的原文修订 ID' }
const buildKey = { ...workspace, buildId: '空间内的构建 ID' }
const chunkKey = {
  ...revisionKey,
  buildId: buildKey.buildId,
  attempt: '索引阶段尝试序号，从 1 开始',
  ordinal: '本次尝试内的片段序号，从 0 开始',
}

export const contextEngineComments = [
  describeTable(contextWorkspaces, {
    table: '知识空间，限定来源、构建与证据的归属',
    columns: {
      id: '知识空间 ID',
      name: '空间名称',
      isDefault: '是否为默认空间，全库至多一个',
    },
  }),
  describeTable(contextCollections, {
    table: '知识集合，规定文档的第一层阅读受众',
    columns: {
      ...workspace,
      id: '空间内的集合 ID',
      name: '集合名称',
      ownerId: '集合管理归属用户 ID',
      departmentId: '集合管理归属部门 ID，可为空',
      classification: '集合内容分级',
      egressPolicyId: '集合外发策略标识，默认仅限本地',
      audience: '集合阅读受众模式，全体、指定角色或指定部门',
      policyEpoch: '集合受众修改序号，恢复旧受众也使之前的清单失效',
    },
  }),
  describeTable(contextDocuments, {
    table: '知识文档，维护跨修订的身份、管理归属和访问条件',
    columns: {
      ...workspace,
      id: documentKey.documentId,
      collectionId: '文档所属集合 ID',
      ownerId: '文档管理归属用户 ID',
      departmentId: '文档管理归属部门 ID，可为空',
      classification: '文档内容分级',
      egressPolicyId: '文档外发策略标识，默认仅限本地',
      audience: '文档阅读受众模式，继承集合或进一步限定角色、部门',
      enabled: '是否允许文档参与发布和读取，默认停用',
      policyEpoch: '文档启停与受众修改序号，恢复原设置也使之前的清单失效',
    },
  }),
  describeTable(contextCollectionTargets, {
    table: '集合定向阅读目标，定向模式下空集拒绝所有人',
    columns: {
      ...workspace,
      collectionId: '受限集合 ID',
      audience: '与集合一致的定向受众模式',
      targetId: '可阅读集合的角色或部门 ID',
    },
  }),
  describeTable(contextDocumentTargets, {
    table: '文档定向阅读目标，须同时满足集合受众条件',
    columns: {
      ...documentKey,
      audience: '与文档一致的定向受众模式',
      targetId: '可阅读文档的角色或部门 ID',
    },
  }),
  describeTable(contextRevisions, {
    table: '不可改写的文档原文修订，仅允许撤销一次',
    columns: {
      ...documentKey,
      id: revisionKey.revisionId,
      revisionNo: '文档内唯一的正整数修订号',
      supersedesId: '本次更正指向的较早修订 ID',
      title: '本次修订的标题',
      body: '完整原文，保留原始换行和空白',
      contentSha256: '由触发器计算的原文 UTF-8 字节 SHA-256 摘要',
      validFrom: '业务有效期起点，含该时刻，空表示无下界',
      validTo: '业务有效期终点，不含该时刻，空表示无上界',
      recordedAt: '修订入库时间',
      revokedAt: '修订撤销时间，空表示未撤销',
      sourceBytes: '不可变的原始文件字节，仅文件修订有值，不授予正文阅读角色',
      sourceMap: '提取正文与原件的结构定位、解析版本和复核要求，与原件同时写入',
    },
  }),
  describeTable(contextAdoptions, {
    table: '文档修订采纳历史，同一文档的采纳区间不可重叠',
    columns: {
      ...revisionKey,
      acceptedAt: '采纳起点，含该时刻',
      replacedAt: '被替换时刻，不含该时刻，空表示尚未关闭',
    },
  }),
  describeTable(contextBuilds, {
    table: '文档索引构建请求及幂等回执',
    columns: {
      ...revisionKey,
      id: buildKey.buildId,
      publishSeq: '文档内单调递增的目标发布序号',
      actorId: '发起构建的用户 ID',
      requestKey: '同一文档和发起人内的幂等请求键',
      requestSha256: '修订与构建参数的 SHA-256 请求指纹',
      parserVersion: '原文解析器版本',
      splitterVersion: '分块策略版本',
      configSha256: '规范化检索配置的 SHA-256 指纹',
      releasedAt: '首次实际发布时刻，历史迁移前未记录的构建和未发布构建为空',
    },
  }),
  describeTable(contextPublications, {
    table: '文档目标构建与当前生效构建指针',
    columns: {
      ...documentKey,
      desiredBuildId: '最近受理的目标构建 ID',
      publishSeq: '目标构建的发布序号',
      activeBuildId: '当前生效构建 ID，首次发布前为空',
      activeSeq: '当前生效发布序号，与生效构建 ID 同时为空或同时存在',
    },
  }),
  describeTable(contextBuildStages, {
    table: '构建阶段状态、尝试租约及完成回执',
    columns: {
      ...buildKey,
      stage: '必需阶段，解析或索引',
      status: '阶段状态，待处理、运行中、可重试、失败或完成',
      attempt: '最近一次领取序号，未领取为 0',
      leaseUntil: '运行中尝试的租约截止时间',
      failureKind: '可重试或最终失败时的原因分类',
      resultSha256: '已完成阶段的结果 SHA-256 指纹',
      target: '按空间、构建、阶段和尝试序号生成的独立目标路径，未领取为空',
    },
  }),
  describeTable(contextIndexAttempts, {
    table: '已领取的索引尝试，隔离不同重试产生的片段',
    columns: { ...buildKey, attempt: chunkKey.attempt },
  }),
  describeTable(contextEvidenceUnits, {
    table: '可独立引用的证据单元，绑定原文修订及必要例外',
    columns: {
      ...revisionKey,
      id: '空间内的证据单元 ID',
      anchor: '主条款的 UTF-8 字节半开区间及从 1 开始的起止行号',
      exceptions: '按原文位置排序去重的必要例外区间，排除主锚点',
      headingPath: '用于展示的标题层级路径',
      exceptionsSha256: '由触发器计算的规范例外数组 SHA-256 指纹',
    },
  }),
  describeTable(contextChunks, {
    table: '单次索引尝试生成的连续原文片段',
    columns: {
      ...chunkKey,
      content: '与原文逐字一致的检索正文',
      anchor: '片段的 UTF-8 字节半开区间及从 1 开始的起止行号',
      contentSha256: '由触发器计算的片段 UTF-8 字节 SHA-256 摘要',
    },
  }),
  describeTable(contextChunkUnits, {
    table: '检索片段与同一修订内证据单元的覆盖关系',
    columns: { ...chunkKey, unitId: '主条款或必要例外与片段相交的证据单元 ID' },
  }),
  describeTable(contextRepresentationIds, {
    table: '摘要版本永久登记，清理正文后仍禁止复用版本键',
    columns: { ...workspace, id: '已使用的摘要版本 ID' },
  }),
  describeTable(contextRepresentations, {
    table: '已发布的不可变摘要版本，可整份退役后清理',
    columns: {
      ...workspace,
      id: '空间内唯一的摘要版本 ID',
      unitIds: '生成时使用的全部证据单元 ID，按 ID 排序且不重复',
      policyVersion: '生成策略版本',
      content: '已发布摘要正文',
      tier: '表达层级，当前固定为摘要',
      contentSha256: '由触发器计算的摘要正文 UTF-8 字节 SHA-256 指纹',
      retiredAt: '整份摘要退役时间，空表示未退役',
    },
  }),
  describeTable(contextDependencies, {
    table: '从摘要来源清单自动投影的依赖边，用于反查和交付复核',
    columns: {
      ...revisionKey,
      representationId: '依赖该证据的摘要版本 ID',
      unitId: '摘要引用的证据单元 ID',
    },
  }),
  describeTable(contextSearchGroups, {
    table: '检索投影回执，关联不可变构建和本次索引尝试',
    columns: {
      ...buildKey,
      attempt: chunkKey.attempt,
      format: '分词投影版本',
      chunkCount: '组内连续片段数量',
      indexedAt: '投影写入时间',
    },
  }),
  describeTable(contextSearchChunks, {
    table: '按构建和原文定位的持久词项与向量关联',
    columns: {
      ...chunkKey,
      contentSha256: '源片段正文的 UTF-8 字节 SHA-256 摘要',
      terms: '正文与标题的去重预选词项，命中后仍须核对原文',
    },
  }),
  describeTable(contextVectorSpaces, {
    table: '知识空间内独立的向量模型与编码协议',
    columns: {
      ...workspace,
      spaceId: '完整模型协议的 SHA-256 十六进制标识',
      provider: '固定的模型提供方',
      model: '模型标识',
      version: '模型修订和输入处理版本',
      dimensions: '向量维度',
      normalization: '向量归一化方法',
      createdAt: '首次登记时间',
    },
  }),
  describeTable(contextVectorBatches, {
    table: '向量生成批次、租约和实际使用量，保留未确认的外发记录',
    columns: {
      ...buildKey,
      spaceId: '向量空间标识',
      id: '空间内的批次 ID',
      attempt: chunkKey.attempt,
      status: '领取、已发出、就绪、失败、费用待查或丢弃状态',
      size: '批次去重后正文数',
      startedAt: '领取时间',
      leaseUntil: '批次租约截止时间',
      finishedAt: '完成或停止时间',
      tokens: '已确认输入用量，未知时留空',
      elapsedMs: '提供方实际耗时，毫秒',
      truncated: '截断条数',
      costCny: '已确认的本批次估算费用，人民币元',
    },
  }),
  describeTable(contextEmbeddings, {
    table: '按知识空间、向量空间及正文摘要共享的持久向量',
    columns: {
      ...workspace,
      spaceId: '向量空间标识',
      contentSha256: '原始 UTF-8 正文的 SHA-256 摘要',
      dimensions: '冻结的模型输出维度',
      batchId: '独占计算此摘要的批次 ID',
      embedding: '单位长度的单精度向量，计算中或待核账时留空',
    },
  }),
] as const
