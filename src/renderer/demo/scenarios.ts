import { DEMO_SCENARIOS, type DemoScenario } from '@shared/demo-scenarios.ts'

export { DEMO_SCENARIOS, type DemoScenario }

export function selectDemoScenario(search: string): DemoScenario {
  const params = new URLSearchParams(search)
  const requested = params.get('scenario')
  const selected = DEMO_SCENARIOS.find((scenario) => scenario.id === requested)
  const scenario = selected ?? DEMO_SCENARIOS[0]
  if (!scenario) throw new Error('At least one browser demo scenario is required.')
  const theme = params.get('theme')
  if (theme !== 'dark' && theme !== 'light') return scenario
  return { ...scenario, settings: { ...scenario.settings, theme } }
}
