import { useEffect, useState } from 'react'
import { type UseFormReturn, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@cherrystudio/ui'
import { Cherry } from '@cherrystudio/ui/icons/providers'
import { LocalAgentIcon } from '@renderer/components/icons/LocalAgentIcon'
import type { ModelSelectorFilter } from '@renderer/components/ModelSelector'
import { PermissionModeSelect } from '@renderer/components/PermissionModeOption'
import {
  CompactModelField,
  type ModelLabels
} from '@renderer/components/resourceCatalog/dialogs/components/EditDialogShared'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import { getPermissionModeCards } from '@renderer/utils/agent'
import { isBaseLocalAgent } from '@shared/ai/localAgent'

import type { ResourceCreateWizardFormValues } from '../types'
import { CreateAvatarPicker } from './CreateAvatarPicker'

const EMPTY_MODEL_LABELS: ModelLabels = {
  modelId: null,
  planModelId: null,
  smallModelId: null,
  contextCompressModelId: null
}

type ModelFieldProps = {
  form: UseFormReturn<ResourceCreateWizardFormValues>
  portalContainer: HTMLElement | null
  modelFilter?: ModelSelectorFilter
  isModelDisabled?: ModelSelectorFilter
  onSettingsNavigate?: (navigate: () => void) => void
}

/** Model picker shared by the basic step and the auto-create entry; owns its label state. */
export function CreateModelField({
  form,
  portalContainer,
  modelFilter,
  isModelDisabled,
  onSettingsNavigate,
  includeAgentOnlyModels = false,
  labelClassName = 'font-medium'
}: ModelFieldProps & { includeAgentOnlyModels?: boolean; labelClassName?: string }) {
  const { t } = useTranslation()
  const [modelLabels, setModelLabels] = useState<ModelLabels>(EMPTY_MODEL_LABELS)

  return (
    <CompactModelField
      form={form}
      name="modelId"
      includeAgentOnlyModels={includeAgentOnlyModels}
      label={t('common.model')}
      labelClassName={labelClassName}
      filter={modelFilter}
      isModelDisabled={isModelDisabled}
      portalContainer={portalContainer}
      modelLabels={modelLabels}
      setModelLabels={setModelLabels}
      onSettingsNavigate={onSettingsNavigate}
      triggerClassName="h-9 rounded-md border border-input bg-transparent px-3 hover:bg-accent/50 aria-expanded:bg-accent/50"
    />
  )
}

type BasicInfoStepProps = {
  disabled: boolean
  onImagePendingChange: (pending: boolean) => void
  form: UseFormReturn<ResourceCreateWizardFormValues>
  portalContainer: HTMLElement | null
  fallbackAvatar: string
  modelFilter?: ModelSelectorFilter
  isModelDisabled?: ModelSelectorFilter
  showAgentFields?: boolean
  onSettingsNavigate?: (navigate: () => void) => void
}

/** Runtime selector shared by the basic step and the auto-create entry. */
export function AgentRuntimeField({
  form,
  portalContainer,
  labelClassName = 'font-medium',
  showLocalHint = true
}: {
  form: UseFormReturn<ResourceCreateWizardFormValues>
  portalContainer: HTMLElement | null
  labelClassName?: string
  showLocalHint?: boolean
}) {
  const { t } = useTranslation()
  const agentType = useWatch({ control: form.control, name: 'agentType' })
  const localProviderId = useWatch({ control: form.control, name: 'localProviderId' })
  const { agents } = useAgents()
  const localRuntimes = agents.filter(
    (agent) => isBaseLocalAgent(agent) && agent.localRuntime?.enabled && Boolean(agent.localRuntime.providerId)
  )
  const selectedRuntimeValue = agentType === 'local' && localProviderId ? `local:${localProviderId}` : 'pi-durable'

  const handleRuntimeChange = (value: string) => {
    if (value === 'pi-durable') {
      form.setValue('agentType', 'pi-durable', { shouldDirty: true })
      form.setValue('localProviderId', null, { shouldDirty: true })
      form.setValue('localPresetId', undefined, { shouldDirty: true })
      return
    }
    if (!value.startsWith('local:')) return
    const providerId = value.slice('local:'.length)
    const target = localRuntimes.find((agent) => agent.localRuntime?.providerId === providerId)
    if (!target?.localRuntime) return
    form.setValue('agentType', 'local', { shouldDirty: true })
    form.setValue('localProviderId', target.localRuntime.providerId, { shouldDirty: true })
    form.setValue('localPresetId', target.localRuntime.presetId, { shouldDirty: true })
  }

  return (
    <>
      <FormField
        control={form.control}
        name="agentType"
        render={() => (
          <FormItem>
            <FormLabel className={labelClassName}>{t('library.config.dialogs.create.runtime.label')}</FormLabel>
            <Select value={selectedRuntimeValue} onValueChange={handleRuntimeChange}>
              <FormControl>
                <SelectTrigger className="h-9 w-full rounded-md border border-input bg-transparent px-3 hover:bg-accent/50 aria-expanded:bg-accent/50">
                  <SelectValue />
                </SelectTrigger>
              </FormControl>
              <SelectContent portalContainer={portalContainer}>
                <SelectItem value="pi-durable">
                  <span className="flex items-center gap-2">
                    <Cherry className="size-4 shrink-0 [--icon-neutral-background:transparent]" />
                    <span>{t('common.default')}</span>
                  </span>
                </SelectItem>
                {localRuntimes.map((runtimeAgent) => (
                  <SelectItem key={runtimeAgent.id} value={`local:${runtimeAgent.localRuntime!.providerId}`}>
                    <span className="flex items-center gap-2">
                      <LocalAgentIcon presetId={runtimeAgent.localRuntime?.presetId} size={16} />
                      <span>{runtimeAgent.name}</span>
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormItem>
        )}
      />
      {showLocalHint && agentType === 'local' ? (
        <div className="rounded-lg border border-border-subtle bg-muted/40 px-3 py-2.5 text-muted-foreground text-xs leading-relaxed">
          {t('library.config.dialogs.create.runtime.local_hint')}
        </div>
      ) : null}
    </>
  )
}

function AgentRuntimeModelFields({
  form,
  portalContainer,
  modelFilter,
  isModelDisabled,
  onSettingsNavigate
}: ModelFieldProps) {
  const { t } = useTranslation()
  const agentType = useWatch({ control: form.control, name: 'agentType' })
  const agentName = useWatch({ control: form.control, name: 'name' })
  const permissionModeCards = getPermissionModeCards(agentType)

  return (
    <>
      <AgentRuntimeField form={form} portalContainer={portalContainer} />
      {agentType !== 'local' ? (
        <>
          <FormField
            control={form.control}
            name="permissionMode"
            render={({ field }) => (
              <FormItem>
                <FormLabel className="font-medium">{t('library.config.agent.field.permission_mode.label')}</FormLabel>
                <PermissionModeSelect
                  cards={permissionModeCards}
                  value={field.value}
                  onValueChange={field.onChange}
                  portalContainer={portalContainer}
                  ariaLabel={t('library.config.agent.field.permission_mode.label')}
                  scopeName={agentName?.trim() || undefined}
                  t={t}
                />
                <FormMessage />
              </FormItem>
            )}
          />
          <CreateModelField
            form={form}
            portalContainer={portalContainer}
            modelFilter={modelFilter}
            isModelDisabled={isModelDisabled}
            onSettingsNavigate={onSettingsNavigate}
            includeAgentOnlyModels
          />
        </>
      ) : null}
    </>
  )
}

/** Avatar + name input. The auto-create entry leaves the name optional (it is generated). */
function AvatarNameField({
  form,
  portalContainer,
  fallbackAvatar,
  disabled,
  onImagePendingChange,
  required = false,
  placeholder
}: {
  form: UseFormReturn<ResourceCreateWizardFormValues>
  portalContainer: HTMLElement | null
  fallbackAvatar: string
  disabled?: boolean
  /** Reports while a chosen image is being prepared, so create waits for it. */
  onImagePendingChange?: (pending: boolean) => void
  required?: boolean
  placeholder?: string
}) {
  const { t } = useTranslation()

  return (
    <FormField
      control={form.control}
      name="name"
      rules={required ? { validate: (value) => value.trim().length > 0 || t('common.required_field') } : undefined}
      render={({ field }) => (
        <FormItem>
          <FormLabel className="font-medium">{t('library.config.dialogs.create.avatar_name_label')}</FormLabel>
          <InputGroup>
            <InputGroupAddon className="py-0">
              <CreateAvatarPicker
                form={form}
                fallbackAvatar={fallbackAvatar}
                portalContainer={portalContainer}
                disabled={disabled}
                onPendingChange={onImagePendingChange}
                avatarClassName="border-0"
                avatarFontSize={18}
              />
            </InputGroupAddon>
            <FormControl>
              <InputGroupInput
                {...field}
                className="pl-1!"
                placeholder={placeholder ?? t('library.config.dialogs.create.name_placeholder')}
              />
            </FormControl>
          </InputGroup>
          <FormMessage />
        </FormItem>
      )}
    />
  )
}

/**
 * Step 1 (shared by assistant + agent): avatar, name, model. The entry's purpose is the description.
 * Reuses the edit-dialog field components verbatim — field names match. Owns its
 * own emoji-picker and model-label state so selecting a model/avatar re-renders
 * only this step, never the dialog shell (keeps DialogContent's ref stable).
 */
export function BasicInfoStep({
  disabled,
  onImagePendingChange,
  form,
  portalContainer,
  fallbackAvatar,
  modelFilter,
  isModelDisabled,
  showAgentFields = false,
  onSettingsNavigate
}: BasicInfoStepProps) {
  useEffect(() => {
    form.setFocus('name')
  }, [form])

  return (
    <div className="flex flex-col gap-4">
      <AvatarNameField
        form={form}
        portalContainer={portalContainer}
        fallbackAvatar={fallbackAvatar}
        disabled={disabled}
        onImagePendingChange={onImagePendingChange}
        required
      />

      {showAgentFields ? (
        <AgentRuntimeModelFields
          form={form}
          portalContainer={portalContainer}
          modelFilter={modelFilter}
          isModelDisabled={isModelDisabled}
          onSettingsNavigate={onSettingsNavigate}
        />
      ) : (
        <CreateModelField
          form={form}
          portalContainer={portalContainer}
          modelFilter={modelFilter}
          isModelDisabled={isModelDisabled}
          onSettingsNavigate={onSettingsNavigate}
        />
      )}
    </div>
  )
}
