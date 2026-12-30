import { performance } from 'node:perf_hooks'

class MutationTiming {
  onDryRunCompleted({ result }) {
    console.log(
      `变异初始化（含基线测试）耗时 ${Math.round(performance.now())} ms，${result.tests.length} 项测试`,
    )
  }

  onMutationTestingPlanReady({ mutantPlans }) {
    this.start = performance.now()
    this.count = mutantPlans.filter((plan) => plan.plan === 'Run').length
  }

  onMutationTestReportReady() {
    console.log(
      `变异执行耗时 ${Math.round(performance.now() - this.start)} ms，计划执行 ${this.count} 个变异`,
    )
  }
}

export const strykerPlugins = [
  { kind: 'Reporter', name: 'timing', injectableClass: MutationTiming },
]
