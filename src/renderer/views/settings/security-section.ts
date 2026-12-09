import type { ApiClient } from '../../../preload/api.d.ts'
import type { SettingsSecurityPatch, SettingsSnapshot } from '@shared/settings-contract.ts'
import {
  inputControl,
  selectControl,
  textareaControl,
  formDataString,
  parseWebAllowedOrigins,
  parseApprovedProviderHosts,
  wireSafetySliders,
} from './fields.ts'
import { DEFAULT_WEB_ALLOWED_ORIGINS } from '@shared/web-origins.ts'
import { sanitizeAutoApprovalLevel } from '@shared/auto-approval.ts'
import {
  formatTrustedCommands,
  parseTrustedCommands,
  sanitizeTrustedCommands,
} from '@shared/command-routing.ts'
import { parseTrustedSshHosts, sanitizeTrustedSshHosts } from '@shared/trusted-ssh-hosts.ts'
import {
  parseTrustedPackageRegistries,
  sanitizeTrustedPackageRegistries,
} from '@shared/trusted-package-registries.ts'
import { parseProductionTargets, sanitizeProductionTargets } from '@shared/production-targets.ts'
import { openEnvironmentSetupReview } from '../environment-setup.ts'

export interface SecuritySection {
  load(snapshot: SettingsSnapshot): void
  collect(data: FormData, dirty: ReadonlySet<string>): SettingsSecurityPatch
  save(data: FormData, dirty: ReadonlySet<string>): Promise<void>
}

/** Collect dirty preferences; trust lists retain their individual save paths. */
export function createSecuritySection(
  form: HTMLFormElement,
  api: ApiClient,
  readModels: () => { safetyModel: string; reviewModel: string },
  getLocalUrl: () => string,
): SecuritySection {
  wireSafetySliders(form)
  // Environment setup writes these settings in main; show what it wrote
  // without reloading the rest of the form over unsaved edits.
  const refreshSuggestedSettings = async (): Promise<void> => {
    const snapshot = await api.settings.getSnapshot()
    textareaControl(form, 'webAllowedOrigins').value = (
      snapshot.webAllowedOrigins?.length ? snapshot.webAllowedOrigins : DEFAULT_WEB_ALLOWED_ORIGINS
    ).join('\n')
    textareaControl(form, 'trustedShellCommands').value = formatTrustedCommands(
      sanitizeTrustedCommands(snapshot.trustedShellCommands),
    )
    textareaControl(form, 'trustedSshHosts').value = sanitizeTrustedSshHosts(
      snapshot.trustedSshHosts,
    ).join('\n')
    textareaControl(form, 'trustedPackageRegistries').value = sanitizeTrustedPackageRegistries(
      snapshot.trustedPackageRegistries,
    ).join('\n')
    selectControl(form, 'shellAutoApprovalLevel').value = sanitizeAutoApprovalLevel(
      snapshot.shellAutoApprovalLevel,
    )
  }
  form.querySelector('#environment-setup-review')?.addEventListener('click', () => {
    void openEnvironmentSetupReview(api, () => {
      void refreshSuggestedSettings()
    })
  })
  return {
    load(snapshot): void {
      textareaControl(form, 'webAllowedOrigins').value = (
        snapshot.webAllowedOrigins?.length
          ? snapshot.webAllowedOrigins
          : DEFAULT_WEB_ALLOWED_ORIGINS
      ).join('\n')
      textareaControl(form, 'approvedProviderHosts').value = (
        snapshot.approvedProviderHosts ?? []
      ).join('\n')
      textareaControl(form, 'trustedShellCommands').value = formatTrustedCommands(
        sanitizeTrustedCommands(snapshot.trustedShellCommands),
      )
      textareaControl(form, 'trustedSshHosts').value = sanitizeTrustedSshHosts(
        snapshot.trustedSshHosts,
      ).join('\n')
      textareaControl(form, 'trustedPackageRegistries').value = sanitizeTrustedPackageRegistries(
        snapshot.trustedPackageRegistries,
      ).join('\n')
      textareaControl(form, 'productionTargets').value = sanitizeProductionTargets(
        snapshot.productionTargets,
      ).join('\n')
      selectControl(form, 'shellAutoApprovalLevel').value = sanitizeAutoApprovalLevel(
        snapshot.shellAutoApprovalLevel,
      )
      const output = form.querySelector<HTMLOutputElement>(
        'output[for="safetyExternalDenyThreshold"]',
      )
      if (output)
        output.textContent = Number(
          inputControl(form, 'safetyExternalDenyThreshold').value,
        ).toFixed(2)
    },
    collect(data, dirty): SettingsSecurityPatch {
      const patch: SettingsSecurityPatch = {}
      const routing = readModels()
      for (const key of [
        'safetyClassifierEnabled',
        'autoRunSandboxCommands',
        'cursorHooksEnabled',
        'mcpAutoAllowReadOnly',
        'defaultReadonlyMode',
        'webAllowUserApproval',
        'providerAllowUserApproval',
      ] as const) {
        if (dirty.has(key)) patch[key] = data.get(key) === 'on'
      }
      if (dirty.has('localServerUrl')) patch.localServerUrl = getLocalUrl()
      if (dirty.has('safetyModel')) patch.safetyModel = routing.safetyModel
      if (dirty.has('reviewModel')) patch.reviewModel = routing.reviewModel
      if (dirty.has('safetyExternalDenyThreshold'))
        patch.safetyExternalDenyThreshold = Number(
          formDataString(data, 'safetyExternalDenyThreshold'),
        )
      if (dirty.has('webAllowedOrigins'))
        patch.webAllowedOrigins = parseWebAllowedOrigins(data.get('webAllowedOrigins'))
      if (dirty.has('approvedProviderHosts'))
        patch.approvedProviderHosts = parseApprovedProviderHosts(data.get('approvedProviderHosts'))
      if (dirty.has('trustedShellCommands'))
        patch.trustedShellCommands = parseTrustedCommands(
          formDataString(data, 'trustedShellCommands'),
        )
      if (dirty.has('shellAutoApprovalLevel'))
        patch.shellAutoApprovalLevel = sanitizeAutoApprovalLevel(data.get('shellAutoApprovalLevel'))
      return patch
    },
    async save(data, dirty): Promise<void> {
      if (dirty.has('trustedSshHosts'))
        await api.settings.set(
          'trustedSshHosts',
          parseTrustedSshHosts(formDataString(data, 'trustedSshHosts')),
        )
      if (dirty.has('trustedPackageRegistries'))
        await api.settings.set(
          'trustedPackageRegistries',
          parseTrustedPackageRegistries(formDataString(data, 'trustedPackageRegistries')),
        )
      if (dirty.has('productionTargets'))
        await api.settings.set(
          'productionTargets',
          parseProductionTargets(formDataString(data, 'productionTargets')),
        )
    },
  }
}
