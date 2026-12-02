/**
 * StudioSetupTray
 *
 * 3-step OS-aware setup flow surfaced as a dialog overlay.
 * Step 1 — Install virtual camera driver
 * Step 2 — Allow camera and microphone
 * Step 3 — Test in your meeting app
 *
 * Uses ConfettiOverlay on completion (respecting prefers-reduced-motion).
 * Never resets existing session state.
 */
import * as React from 'react'
import {
  Check,
  X,
  ArrowLeft,
  ArrowRight,
  RefreshDot,
  DeviceDesktop,
  Lock,
  VideoPlus,
  Loader2,
} from 'tabler-icons-react'
import { ICON_SIZE, ICON_STROKE } from '../../../../components/ui/icons'
import { Button } from '../../../../components/ui/button'
import { ConfettiOverlay } from '../../../../components/ui/confetti-overlay'
import { useStudioV2Store } from '../../../../store/slices/studioV2Slice'
import { cn } from '../../../../lib/utils'
import { isStudioSetupComplete } from '../../../../../shared/virtual-studio-utils'
import type { DriverAuditStatus, StudioOS } from '../../../../../shared/virtual-studio-types'

// ─── Types ───────────────────────────────────────────────────────────────────

type SetupStep = 0 | 1 | 2

export interface StudioSetupTrayProps {
  open?: boolean
  isOpen?: boolean
  onClose: () => void
}

const STEP_LABELS = [
  'Install virtual camera driver',
  'Allow camera and microphone',
  'Test in your meeting app',
] as const

// ─── Step subcomponents ───────────────────────────────────────────────────────

function StepDot({ index, current, done }: { index: number; current: SetupStep; done: boolean }) {
  const isActive = index === current

  return (
    <div
      className={cn(
        'flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-[11px] font-semibold transition-colors',
        done
          ? 'border-success bg-success/15 text-success'
          : isActive
            ? 'border-accent bg-accent/15 text-accent'
            : 'border-line bg-ctl text-muted',
      )}
    >
      {done ? <Check size={12} strokeWidth={ICON_STROKE} /> : index + 1}
    </div>
  )
}

function getOsDriverInstructions(os: StudioOS): string {
  if (os === 'win32') {
    return 'Windows: Register the DirectShow virtual camera driver or install OBS Virtual Camera & VB-Audio Virtual Cable.'
  }
  if (os === 'darwin') {
    return 'macOS: Approve the Camera Extension in System Settings > Privacy & Security, or install OBS Virtual Camera & BlackHole.'
  }
  return 'Linux: Install and load the v4l2loopback kernel module for virtual camera output and PipeWire/PulseAudio virtual sink.'
}

// ─── Step 1: Drivers ─────────────────────────────────────────────────────────

function DriverStep({ os, onNext, driverDone }: { os: StudioOS; onNext: () => void; driverDone: boolean }) {
  const [checking, setChecking] = React.useState(false)
  const [installing, setInstalling] = React.useState(false)
  const [result, setResult] = React.useState<DriverAuditStatus | null>(null)
  const [installMsg, setInstallMsg] = React.useState<string | null>(null)
  const { dispatch } = useStudioV2Store()

  const handleCheck = React.useCallback(async () => {
    setChecking(true)
    setInstallMsg(null)
    try {
      const status = await window.electronAPI?.studioV2?.checkDrivers?.()
      if (status) {
        setResult(status as DriverAuditStatus)
        if (status.cameraDriverInstalled || status.micDriverInstalled) {
          const verified = await window.electronAPI?.studioV2?.verifySetupStep?.('driver')
          const done = Boolean(verified?.steps?.driver) || (status.cameraDriverInstalled && status.micDriverInstalled)
          if (done) {
            void dispatch({ type: 'setup/set-step', step: 'driver', completed: true })
          }
        }
      }
    } catch {
      /* noop */
    } finally {
      setChecking(false)
    }
  }, [dispatch])

  const handleInstall = React.useCallback(async () => {
    setInstalling(true)
    setInstallMsg(null)
    try {
      const res = await window.electronAPI?.studioV2?.installDriver?.()
      if (res) {
        if (res.success) {
          setInstallMsg('Driver installed successfully.')
          void dispatch({ type: 'setup/set-step', step: 'driver', completed: true })
          await handleCheck()
        } else {
          setInstallMsg(res.instructions ?? res.error ?? 'Installation failed.')
        }
      }
    } catch {
      setInstallMsg('Driver installation encountered an error.')
    } finally {
      setInstalling(false)
    }
  }, [dispatch, handleCheck])

  // Check on mount
  React.useEffect(() => {
    void handleCheck()
  }, [handleCheck])

  const driversOk = Boolean(result?.cameraDriverInstalled && result?.micDriverInstalled)

  return (
    <div className="flex flex-col gap-4">
      <div className="text-sm text-fg font-medium">{STEP_LABELS[0]}</div>
      <p className="text-[11px] text-muted leading-relaxed">{getOsDriverInstructions(os)}</p>

      {/* Status box */}
      <div className="rounded-lg border border-line bg-ctl p-3 flex flex-col gap-2">
        {checking && (
          <span className="flex items-center gap-2 text-[11px] text-muted">
            <Loader2 size={12} strokeWidth={ICON_STROKE} className="animate-spin" /> Checking drivers…
          </span>
        )}
        {!checking && result && (
          <>
            <StatusRow label="Virtual Camera" ok={result.cameraDriverInstalled} />
            <StatusRow label="Virtual Microphone" ok={result.micDriverInstalled} />
            {result.limitations && result.limitations.length > 0 && (
              <p className="text-[11px] text-warning mt-1 leading-relaxed">{result.limitations.join(' ')}</p>
            )}
          </>
        )}
      </div>

      {installMsg && <p className="text-[11px] text-muted bg-ctl rounded-md px-3 py-2 leading-relaxed">{installMsg}</p>}

      <div className="flex gap-2">
        {!driversOk && (
          <Button
            variant="primary"
            size="sm"
            onClick={handleInstall}
            disabled={installing}
            className="gap-1 text-[11px]"
          >
            {installing ? (
              <Loader2 size={12} strokeWidth={ICON_STROKE} className="animate-spin" />
            ) : (
              <DeviceDesktop size={ICON_SIZE - 2} strokeWidth={ICON_STROKE} />
            )}
            Install
          </Button>
        )}
        <Button variant="secondary" size="sm" onClick={handleCheck} disabled={checking} className="gap-1 text-[11px]">
          <RefreshDot size={ICON_SIZE - 2} strokeWidth={ICON_STROKE} />
          Re-check
        </Button>
        <Button
          variant={driversOk || driverDone ? 'primary' : 'secondary'}
          size="sm"
          onClick={onNext}
          className="ml-auto gap-1 text-[11px]"
        >
          Next
          <ArrowRight size={ICON_SIZE - 2} strokeWidth={ICON_STROKE} />
        </Button>
      </div>
    </div>
  )
}

// ─── Step 2: Permissions ─────────────────────────────────────────────────────

function PermissionsStep({ onBack, onNext }: { onBack: () => void; onNext: () => void }) {
  const [checking, setChecking] = React.useState(false)
  const [cameraOk, setCameraOk] = React.useState(false)
  const [micOk, setMicOk] = React.useState(false)
  const { dispatch } = useStudioV2Store()

  const requestPermissions = React.useCallback(async () => {
    setChecking(true)
    try {
      if (navigator.mediaDevices?.getUserMedia) {
        const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true })
        stream.getTracks().forEach((t) => t.stop())
      }
      setCameraOk(true)
      setMicOk(true)
      onNext()
      void window.electronAPI?.studioV2?.verifySetupStep?.('permissions')
      void dispatch({ type: 'setup/set-step', step: 'permissions', completed: true })
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      setCameraOk(!msg.toLowerCase().includes('video'))
      setMicOk(!msg.toLowerCase().includes('audio'))
    } finally {
      setChecking(false)
    }
  }, [dispatch, onNext])

  return (
    <div className="flex flex-col gap-4">
      <div className="text-sm text-fg font-medium">{STEP_LABELS[1]}</div>
      <p className="text-[11px] text-muted leading-relaxed">
        Grant the app access to your camera and microphone so it can capture and pass through your devices.
      </p>

      <div className="rounded-lg border border-line bg-ctl p-3 flex flex-col gap-2">
        {checking ? (
          <span className="flex items-center gap-2 text-[11px] text-muted">
            <Loader2 size={12} strokeWidth={ICON_STROKE} className="animate-spin" /> Requesting permissions…
          </span>
        ) : (
          <>
            <StatusRow label="Camera" ok={cameraOk} />
            <StatusRow label="Microphone" ok={micOk} />
          </>
        )}
      </div>

      <div className="flex gap-2">
        <Button variant="secondary" size="sm" onClick={onBack} className="gap-1 text-[11px]">
          <ArrowLeft size={ICON_SIZE - 2} strokeWidth={ICON_STROKE} />
          Back
        </Button>
        <Button
          variant="primary"
          size="sm"
          onClick={() => void requestPermissions()}
          disabled={checking}
          className="ml-auto gap-1 text-[11px]"
        >
          <Lock size={ICON_SIZE - 2} strokeWidth={ICON_STROKE} />
          Allow & Continue
        </Button>
      </div>
    </div>
  )
}

// ─── Step 3: Test ─────────────────────────────────────────────────────────────

function TestStep({ onBack, onDone }: { onBack: () => void; onDone: () => void }) {
  const videoRef = React.useRef<HTMLVideoElement>(null)
  const [streamError, setStreamError] = React.useState<string | null>(null)
  const { dispatch } = useStudioV2Store()

  React.useEffect(() => {
    let stream: MediaStream | null = null

    if (navigator.mediaDevices?.getUserMedia) {
      navigator.mediaDevices
        .getUserMedia({ video: true, audio: false })
        .then((s) => {
          stream = s
          if (videoRef.current) {
            videoRef.current.srcObject = s
          }
          setStreamError(null)
        })
        .catch((err: unknown) => {
          setStreamError(err instanceof Error ? err.message : 'Camera unavailable')
        })
    }

    return () => {
      stream?.getTracks().forEach((t) => t.stop())
      if (videoRef.current) {
        // eslint-disable-next-line react-hooks/exhaustive-deps
        videoRef.current.srcObject = null
      }
    }
  }, [])

  const handleDone = React.useCallback(async () => {
    await window.electronAPI?.studioV2?.verifySetupStep?.('tested')
    await dispatch({ type: 'setup/set-step', step: 'tested', completed: true })
    onDone()
  }, [dispatch, onDone])

  return (
    <div className="flex flex-col gap-4">
      <div className="text-sm text-fg font-medium">{STEP_LABELS[2]}</div>
      <p className="text-[11px] text-muted leading-relaxed">
        Select &ldquo;DemoThat Virtual Camera&rdquo; and &ldquo;DemoThat Virtual Mic&rdquo; in Zoom, Meet, or OBS, then
        confirm below.
      </p>

      <div className="relative aspect-video w-full overflow-hidden rounded-lg bg-ctl border border-line">
        {streamError ? (
          <div className="absolute inset-0 flex items-center justify-center text-[11px] text-danger">{streamError}</div>
        ) : (
          <video ref={videoRef} autoPlay muted playsInline className="h-full w-full object-cover" />
        )}
        <div className="absolute top-2 right-2 rounded border border-line/50 bg-panel/80 px-1.5 py-0.5 text-[11px] font-mono text-fg backdrop-blur-sm">
          <VideoPlus size={10} strokeWidth={ICON_STROKE} className="inline mr-1" />
          LIVE
        </div>
      </div>

      <div className="flex gap-2">
        <Button variant="secondary" size="sm" onClick={onBack} className="gap-1 text-[11px]">
          <ArrowLeft size={ICON_SIZE - 2} strokeWidth={ICON_STROKE} />
          Back
        </Button>
        <Button variant="primary" size="sm" onClick={() => void handleDone()} className="ml-auto gap-1 text-[11px]">
          <Check size={ICON_SIZE - 2} strokeWidth={ICON_STROKE} />
          Finish Setup
        </Button>
      </div>
    </div>
  )
}

// ─── Shared row ───────────────────────────────────────────────────────────────

function StatusRow({ label, ok }: { label: string; ok: boolean }) {
  return (
    <div className="flex items-center gap-2 text-[11px]">
      {ok ? (
        <Check size={12} strokeWidth={ICON_STROKE} className="text-success shrink-0" />
      ) : (
        <X size={12} strokeWidth={ICON_STROKE} className="text-danger shrink-0" />
      )}
      <span className={ok ? 'text-fg' : 'text-muted'}>{label}</span>
    </div>
  )
}

// ─── Main component ───────────────────────────────────────────────────────────

export const StudioSetupTray: React.FC<StudioSetupTrayProps> = ({ open, isOpen, onClose }) => {
  const effectiveOpen = Boolean(open ?? isOpen)
  const { state, dispatch, init } = useStudioV2Store()
  const [currentStep, setCurrentStep] = React.useState<SetupStep>(0)
  const [showConfetti, setShowConfetti] = React.useState(false)
  const [synced, setSynced] = React.useState(false)

  React.useEffect(() => {
    if (!effectiveOpen) {
      setSynced(false)
      return
    }
    let mounted = true
    let cleanup: (() => void) | undefined
    setSynced(false)
    void init().then((c) => {
      cleanup = c
      if (mounted) setSynced(true)
    })
    return () => {
      mounted = false
      cleanup?.()
    }
  }, [effectiveOpen, init])

  React.useEffect(() => {
    if (!effectiveOpen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [effectiveOpen, onClose])

  const stepsDone = state?.setup?.steps ?? { driver: false, permissions: false, tested: false }
  const { driver: driverDone, permissions: permDone, tested: testedDone } = stepsDone
  const allReady = isStudioSetupComplete(state.setup)
  const didPickInitialStepRef = React.useRef(false)

  // Auto-advance to first incomplete step once fresh state is loaded on open
  React.useEffect(() => {
    if (!effectiveOpen || !synced) {
      didPickInitialStepRef.current = false
      return
    }
    if (didPickInitialStepRef.current) return
    didPickInitialStepRef.current = true
    if (!driverDone) setCurrentStep(0)
    else if (!permDone) setCurrentStep(1)
    else if (!testedDone) setCurrentStep(2)
    else setCurrentStep(2)
  }, [effectiveOpen, synced, driverDone, permDone, testedDone])

  const handleDone = React.useCallback(() => {
    setShowConfetti(true)
  }, [])

  const handleSkip = React.useCallback(() => {
    void dispatch({ type: 'setup/skip', skipped: true })
    onClose()
  }, [dispatch, onClose])

  if (!effectiveOpen) return null

  const steps = [
    { label: STEP_LABELS[0], done: driverDone },
    { label: STEP_LABELS[1], done: permDone },
    { label: STEP_LABELS[2], done: testedDone },
  ]

  return (
    <>
      {/* Backdrop */}
      <div className="fixed inset-0 z-50 bg-bg/60 backdrop-blur-sm" onClick={onClose} aria-hidden="true" />

      {/* Panel */}
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Virtual Studio Setup"
        className="fixed inset-0 z-50 flex items-center justify-center p-6 pointer-events-none"
      >
        <div
          className="pointer-events-auto relative w-full max-w-lg rounded-xl border border-line bg-panel shadow-2xl"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div className="flex items-center justify-between border-b border-line px-5 py-4">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-fg tracking-tight">Virtual Studio Setup</h2>
              {allReady && (
                <span className="rounded-full bg-success/15 px-2 py-0.5 text-[11px] font-medium text-success">
                  Ready
                </span>
              )}
            </div>
            <button
              onClick={onClose}
              className="rounded-ctl p-1 text-muted hover:bg-ctl hover:text-fg transition-colors"
              aria-label="Close setup"
            >
              <X size={16} strokeWidth={ICON_STROKE} />
            </button>
          </div>

          {/* Step dots */}
          <div
            role="tablist"
            aria-label="Setup steps"
            className="flex items-center gap-2 border-b border-line px-5 py-3"
          >
            {steps.map((s, i) => (
              <React.Fragment key={s.label}>
                <div
                  role="tab"
                  tabIndex={0}
                  aria-selected={i === currentStep}
                  className="flex items-center gap-1.5 text-left cursor-pointer"
                  onClick={() => setCurrentStep(i as SetupStep)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      setCurrentStep(i as SetupStep)
                    }
                  }}
                >
                  <StepDot index={i} current={currentStep} done={s.done} />
                  <span
                    className={cn(
                      'text-[11px] font-medium transition-colors',
                      i === currentStep ? 'text-fg' : 'text-muted',
                    )}
                  >
                    {s.label}
                  </span>
                </div>
                {i < steps.length - 1 && <div className="flex-1 h-px bg-line" aria-hidden="true" />}
              </React.Fragment>
            ))}
          </div>

          {/* Step content */}
          <div className="px-5 py-5">
            {synced && currentStep === 0 && (
              <DriverStep os={state.setup.os} onNext={() => setCurrentStep(1)} driverDone={driverDone} />
            )}
            {synced && currentStep === 1 && (
              <PermissionsStep onBack={() => setCurrentStep(0)} onNext={() => setCurrentStep(2)} />
            )}
            {synced && currentStep === 2 && <TestStep onBack={() => setCurrentStep(1)} onDone={handleDone} />}
          </div>

          {/* Skip footer */}
          <div className="flex items-center justify-between border-t border-line px-5 py-3">
            <button
              type="button"
              onClick={handleSkip}
              className="text-[11px] text-muted hover:text-fg transition-colors"
            >
              Skip for now
            </button>
            <span className="text-[11px] text-muted">
              {currentStep + 1} / {steps.length}
            </span>
          </div>
        </div>
      </div>

      <ConfettiOverlay trigger={showConfetti} />
    </>
  )
}
