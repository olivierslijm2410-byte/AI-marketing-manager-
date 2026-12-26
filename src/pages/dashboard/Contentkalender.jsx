import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { supabase } from '../../supabaseClient'
import { useAuth } from '../../context/useAuth'
import {
  approvePatch,
  planningGate,
  regenerateResetPatch,
  rejectCaptionPatch,
  rejectImagePatch,
} from '../../lib/contentGate'

const GENERATE_ERROR_MESSAGE = 'Genereren mislukt, probeer opnieuw.'
const APPROVE_ERROR_MESSAGE = 'Goedkeuren mislukt, probeer opnieuw.'
const REJECT_ERROR_MESSAGE = 'Afwijzen mislukt, probeer opnieuw.'
const IMAGE_GENERATE_ERROR_MESSAGE = 'Genereren van afbeelding mislukt, probeer opnieuw.'
const SCHEDULE_SUGGEST_ERROR_MESSAGE = 'Kon geen planningsvoorstel ophalen, probeer opnieuw.'
const SCHEDULE_CONFIRM_ERROR_MESSAGE = 'Bevestigen mislukt, probeer opnieuw.'
const SCHEDULE_PAST_WARNING_MESSAGE = 'Dit tijdstip ligt in het verleden. Kies een datum en tijd in de toekomst.'
const SCHEDULE_INVALID_WARNING_MESSAGE = 'Ongeldige datum of tijd. Kies een geldig tijdstip.'

// Buiten de component, zodat de React-linter de klok niet als render-side-effect ziet.
function isInPast(date) {
  return date.getTime() <= Date.now()
}

const cardStyle = {
  textAlign: 'left',
  border: '1px solid var(--border)',
  borderRadius: '4px',
  padding: '16px',
  marginBottom: '12px',
}

const detailStyle = {
  marginTop: '12px',
  paddingTop: '12px',
  borderTop: '1px solid var(--border)',
}

const badgeStyle = {
  marginLeft: '8px',
  fontSize: '0.75em',
  color: 'var(--text)',
  border: '1px solid var(--border)',
  borderRadius: '3px',
  padding: '2px 8px',
}

const generatedImageStyle = {
  display: 'block',
  maxWidth: '400px',
  width: '100%',
  borderRadius: '4px',
  border: '1px solid var(--border)',
}

const STATUS_LABELS = {
  concept: 'Concept',
  wacht_op_goedkeuring: 'Wacht op goedkeuring',
  goedgekeurd: 'Goedgekeurd',
  afgewezen: 'Afgewezen',
  gepland: 'Gepland',
  geplaatst: 'Geplaatst',
  mislukt: 'Mislukt',
}

// Zet een ISO-timestamp om naar de waarde die een <input type="datetime-local"> nodig heeft,
// in de lokale tijdzone van de browser (voor NL-gebruikers is dat Europe/Amsterdam).
function toDatetimeLocalValue(isoString) {
  if (!isoString) return ''
  const date = new Date(isoString)
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function capitalize(text) {
  if (typeof text !== 'string' || text === '') return text
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function FunnelStageBadge({ funnelStage }) {
  if (!funnelStage) return null
  return <span style={badgeStyle}>{capitalize(funnelStage)}</span>
}

function PostStatusBadge({ status }) {
  return <span style={badgeStyle}>{STATUS_LABELS[status] ?? capitalize(status)}</span>
}

export default function Contentkalender() {
  const { user } = useAuth()
  const [loading, setLoading] = useState(true)
  const [websiteChannel, setWebsiteChannel] = useState(null)
  const [posts, setPosts] = useState([])

  const [expandedPostId, setExpandedPostId] = useState(null)

  const [generateStatus, setGenerateStatus] = useState('idle')
  const [generateError, setGenerateError] = useState('')

  // '' | 'prompt' | 'image' — lokale sub-stap tijdens de generate-afbeelding-flow.
  // image_status op de post zelf is de bron van waarheid voor de rest van de UI.
  const [imageStep, setImageStep] = useState('')

  const [approveStatus, setApproveStatus] = useState('idle')
  const [approveError, setApproveError] = useState('')

  const [showRejectForm, setShowRejectForm] = useState(false)
  const [rejectReasonInput, setRejectReasonInput] = useState('')
  const [showImageRejectForm, setShowImageRejectForm] = useState(false)
  const [imageRejectReasonInput, setImageRejectReasonInput] = useState('')
  const [rejectStatus, setRejectStatus] = useState('idle')
  const [rejectError, setRejectError] = useState('')

  // 'idle' | 'suggesting' | 'ready' | 'confirming' | 'error'
  const [scheduleStatus, setScheduleStatus] = useState('idle')
  const [scheduleError, setScheduleError] = useState('')
  const [scheduleWarning, setScheduleWarning] = useState('')
  // Welke stap faalde: 'suggest' (voorstel ophalen) of 'save' (tijdstip opslaan).
  // Bepaalt wat "Opnieuw proberen" doet.
  const [scheduleFailedStep, setScheduleFailedStep] = useState(null)
  const [scheduleInput, setScheduleInput] = useState('')

  useEffect(() => {
    let cancelled = false

    async function loadContentkalenderData() {
      setLoading(true)

      const { data: channel } = await supabase
        .from('channels')
        .select('id, website_url')
        .eq('user_id', user.id)
        .eq('platform', 'website')
        .maybeSingle()

      if (cancelled) return
      setWebsiteChannel(channel)

      // Posts horen bij het Instagram-kanaal (daar wordt gepubliceerd). Oude posts
      // kunnen nog aan het websitekanaal hangen; die blijven zichtbaar, zodat ze
      // niet onbereikbaar worden.
      const { data: contentChannels } = await supabase
        .from('channels')
        .select('id')
        .eq('user_id', user.id)
        .in('platform', ['instagram', 'website'])

      if (cancelled) return
      const channelIds = (contentChannels ?? []).map((c) => c.id)

      if (channelIds.length > 0) {
        const { data: channelPosts } = await supabase
          .from('posts')
          .select('*')
          .in('channel_id', channelIds)
          .order('priority', { ascending: true })

        if (cancelled) return
        setPosts(channelPosts ?? [])
      }

      setLoading(false)
    }

    loadContentkalenderData()

    return () => {
      cancelled = true
    }
  }, [user.id])

  function updatePostInState(postId, fields) {
    setPosts((prev) => prev.map((post) => (post.id === postId ? { ...post, ...fields } : post)))
  }

  function handleTogglePost(postId) {
    if (expandedPostId === postId) {
      setExpandedPostId(null)
      return
    }

    setGenerateStatus('idle')
    setGenerateError('')
    setImageStep('')
    setApproveStatus('idle')
    setApproveError('')
    setShowRejectForm(false)
    setRejectReasonInput('')
    setShowImageRejectForm(false)
    setImageRejectReasonInput('')
    setRejectStatus('idle')
    setRejectError('')
    setScheduleStatus('idle')
    setScheduleError('')
    setScheduleInput('')
    setExpandedPostId(postId)
    setScheduleWarning('')
    setScheduleFailedStep(null)

    const post = posts.find((p) => p.id === postId)
    if (post && (post.status === 'goedgekeurd' || post.status === 'gepland')) {
      if (post.scheduled_at) {
        setScheduleInput(toDatetimeLocalValue(post.scheduled_at))
        setScheduleStatus('ready')
      }
    }
  }

  // Planning wordt pas na een bewuste klik op "Planning voorstellen" opgehaald.
  function handleProposeSchedule(post) {
    setScheduleWarning('')
    const gate = planningGate(post)
    if (!gate.ok) {
      setScheduleWarning(gate.message)
      return
    }
    if (post.status === 'goedgekeurd') {
      fetchScheduleSuggestion(post.id)
      return
    }
    // Al gepland: het bestaande tijdstip tonen; wijzigen gaat via de bevestigknop.
    setScheduleInput(toDatetimeLocalValue(post.scheduled_at))
    setScheduleStatus('ready')
  }

  async function persistPatch(postId, patch) {
    return supabase.from('posts').update(patch).eq('id', postId)
  }

  async function fetchScheduleSuggestion(postId) {
    setScheduleStatus('suggesting')
    setScheduleError('')
    setScheduleFailedStep(null)

    try {
      const {
        data: { session },
      } = await supabase.auth.getSession()

      const response = await fetch(
        `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/suggest-schedule`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${session?.access_token}`,
          },
          body: JSON.stringify({ post_id: postId }),
        }
      )

      const data = await response.json()

      if (!response.ok || data.error) {
        throw new Error(SCHEDULE_SUGGEST_ERROR_MESSAGE)
      }

      updatePostInState(postId, {
        scheduled_at: data.scheduled_at,
        schedule_suggestion_reason: data.schedule_suggestion_reason,
      })
      setScheduleInput(toDatetimeLocalValue(data.scheduled_at))
      setScheduleStatus('ready')
    } catch {
      setScheduleStatus('error')
      setScheduleError(SCHEDULE_SUGGEST_ERROR_MESSAGE)
      setScheduleFailedStep('suggest')
    }
  }

  async function handleConfirmSchedule(postId) {
    if (!scheduleInput) return

    setScheduleStatus('confirming')
    setScheduleError('')
    setScheduleWarning('')
    setScheduleFailedStep(null)

    try {
      // scheduleInput komt uit <input type="datetime-local">: lokale tijd zonder tijdzone-info.
      // new Date(...) interpreteert dit correct als lokale tijd van de browser.
      const scheduledAt = new Date(scheduleInput)

      if (Number.isNaN(scheduledAt.getTime())) {
        setScheduleWarning(SCHEDULE_INVALID_WARNING_MESSAGE)
        setScheduleStatus('ready')
        return
      }

      // Niet opslaan met een tijdstip in het verleden: de cron zou zo'n post direct oppakken.
      if (isInPast(scheduledAt)) {
        setScheduleWarning(SCHEDULE_PAST_WARNING_MESSAGE)
        setScheduleStatus('ready')
        return
      }

      const scheduledAtIso = scheduledAt.toISOString()

      const { data: updated, error } = await supabase
        .from('posts')
        .update({ scheduled_at: scheduledAtIso, status: 'gepland' })
        .eq('id', postId)
        .select()
        .single()

      if (error || !updated) {
        setScheduleStatus('error')
        setScheduleError(SCHEDULE_CONFIRM_ERROR_MESSAGE)
        setScheduleFailedStep('save')
        return
      }

      updatePostInState(postId, updated)
      setScheduleInput(toDatetimeLocalValue(updated.scheduled_at))
      setScheduleStatus('ready')
    } catch {
      setScheduleStatus('error')
      setScheduleError(SCHEDULE_CONFIRM_ERROR_MESSAGE)
      setScheduleFailedStep('save')
    }
  }

  // Gedeeld door "Genereer caption" en "Afwijzen": generate-copy geeft de
  // volledige bijgewerkte velden terug, dus geen aparte re-fetch nodig.
  async function callGenerateCopy(postId) {
    const {
      data: { session },
    } = await supabase.auth.getSession()

    const response = await fetch(
      `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/generate-copy`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session?.access_token}`,
        },
        body: JSON.stringify({ post_id: postId }),
      }
    )

    const data = await response.json()

    if (!response.ok || data.error) {
      throw new Error(GENERATE_ERROR_MESSAGE)
    }

    return data
  }

  async function handleGenerateCaption(postId) {
    setGenerateStatus('generating')
    setGenerateError('')

    try {
      const data = await callGenerateCopy(postId)
      updatePostInState(postId, {
        caption: data.caption,
        hashtags: data.hashtags,
        status: data.status,
        ...regenerateResetPatch('caption'),
      })
      await persistPatch(postId, regenerateResetPatch('caption'))
      setApproveStatus('idle')
      setGenerateStatus('idle')
    } catch {
      setGenerateStatus('error')
      setGenerateError(GENERATE_ERROR_MESSAGE)
    }
  }

  async function callGenerateImagePrompt(postId) {
    const {
      data: { session },
    } = await supabase.auth.getSession()

    const response = await fetch(
      `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/generate-image-prompt`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session?.access_token}`,
        },
        body: JSON.stringify({ post_id: postId }),
      }
    )

    const data = await response.json()

    if (!response.ok || data.error) {
      throw new Error(data.reden || data.error || IMAGE_GENERATE_ERROR_MESSAGE)
    }

    return data
  }

  async function callGeneratePostImage(postId) {
    const {
      data: { session },
    } = await supabase.auth.getSession()

    const response = await fetch(
      `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/generate-post-image`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session?.access_token}`,
        },
        body: JSON.stringify({ post_id: postId }),
      }
    )

    const data = await response.json()

    if (!response.ok || data.error) {
      throw new Error(data.reden || data.error || IMAGE_GENERATE_ERROR_MESSAGE)
    }

    return data
  }

  // Twee-staps-flow: eerst de Flux-prompt laten opstellen, dan pas de afbeelding
  // laten genereren. Bij een fout in stap 1 slaan we stap 2 over. Dezelfde functie
  // dient ook voor "opnieuw genereren"/"opnieuw proberen" — de backend overschrijft
  // (upsert) op post_id, geen aparte retry-logica nodig.
  async function handleGenerateImage(postId) {
    setImageStep('prompt')

    let promptData
    try {
      promptData = await callGenerateImagePrompt(postId)
    } catch (err) {
      setImageStep('')
      updatePostInState(postId, { image_status: 'failed', image_error: err.message })
      return
    }

    updatePostInState(postId, { image_status: promptData.image_status, image_prompt: promptData.image_prompt })
    setImageStep('image')

    try {
      const imageData = await callGeneratePostImage(postId)
      updatePostInState(postId, {
        image_status: imageData.image_status,
        image_url: imageData.image_url,
        ...regenerateResetPatch('afbeelding'),
      })
      await persistPatch(postId, regenerateResetPatch('afbeelding'))
      // De database kan de status hebben teruggezet naar 'wacht_op_goedkeuring'. Haal de volledige post op.
      const { data: vers } = await supabase.from('posts').select('*').eq('id', postId).single()
      if (vers) updatePostInState(postId, vers)
      setApproveStatus('idle')
    } catch (err) {
      updatePostInState(postId, { image_status: 'failed', image_error: err.message })
    } finally {
      setImageStep('')
    }
  }

  // Keurt één onderdeel goed (caption of afbeelding). De post wordt pas 'goedgekeurd' als beide goed zijn.
  async function handleApproveOnderdeel(postId, veld) {
    setApproveStatus('approving')
    setApproveError('')

    try {
      const { data: updated, error } = await supabase
        .from('posts')
        .update(approvePatch(veld))
        .eq('id', postId)
        .select()
        .single()

      if (error || !updated) {
        setApproveStatus('error')
        setApproveError(APPROVE_ERROR_MESSAGE)
        return
      }

      let resultaat = updated
      if (updated.caption_goedgekeurd && updated.afbeelding_goedgekeurd && updated.status === 'wacht_op_goedkeuring') {
        const { data: goedgekeurd, error: statusError } = await supabase
          .from('posts')
          .update({ status: 'goedgekeurd' })
          .eq('id', postId)
          .select()
          .single()

        if (statusError || !goedgekeurd) {
          setApproveStatus('error')
          setApproveError(APPROVE_ERROR_MESSAGE)
          return
        }
        resultaat = goedgekeurd
      }

      updatePostInState(postId, resultaat)
      setApproveStatus('success')
    } catch {
      setApproveStatus('error')
      setApproveError(APPROVE_ERROR_MESSAGE)
    }
  }

  async function handleSubmitRejection(event, postId) {
    event.preventDefault()
    const reason = rejectReasonInput.trim()
    if (!reason) return

    setRejectStatus('rejecting')
    setRejectError('')

    // Alleen de afwijzing vastleggen. Nieuwe caption ontstaat pas bij een bewuste klik op "Opnieuw genereren".
    const patch = rejectCaptionPatch(reason)
    const { error: updateError } = await persistPatch(postId, patch)

    if (updateError) {
      setRejectStatus('error')
      setRejectError(REJECT_ERROR_MESSAGE)
      return
    }

    updatePostInState(postId, patch)
    setRejectStatus('idle')
    setShowRejectForm(false)
    setRejectReasonInput('')
  }

  // Afwijzen van de afbeelding zet alleen de vlag en de reden. Er wordt niets gegenereerd.
  async function handleRejectImage(postId, reason) {
    setApproveStatus('approving')
    setApproveError('')

    const patch = rejectImagePatch(reason)
    const { error: updateError } = await persistPatch(postId, patch)

    if (updateError) {
      setApproveStatus('error')
      setApproveError(REJECT_ERROR_MESSAGE)
      return
    }

    updatePostInState(postId, patch)
    setApproveStatus('idle')
    setShowImageRejectForm(false)
    setImageRejectReasonInput('')
  }

  function renderImageSection(post) {
    const isBusy = imageStep !== ''
    const isGenerating = post.image_status === 'generating' || imageStep === 'prompt'

    let generatingText = 'Bezig met genereren... dit kan tot een minuut duren'
    if (imageStep === 'prompt') {
      generatingText = 'Prompt wordt gemaakt...'
    } else if (imageStep === 'image') {
      generatingText = 'Afbeelding wordt gegenereerd... dit kan tot een minuut duren'
    }

    return (
      <div style={{ marginTop: '12px' }}>
        <h3>Afbeelding</h3>

        {isGenerating ? (
          <p>{generatingText}</p>
        ) : post.image_status === 'completed' && post.image_url ? (
          <div>
            <img src={post.image_url} alt={post.topic} style={generatedImageStyle} />
            <div style={{ marginTop: '12px' }}>
              <button type="button" onClick={() => handleGenerateImage(post.id)} disabled={isBusy}>
                Opnieuw genereren
              </button>
            </div>
            {post.status === 'wacht_op_goedkeuring' && !post.afbeelding_goedgekeurd && (
              <div style={{ marginTop: '12px' }}>
                {post.afbeelding_afgewezen ? (
                  <p>Afbeelding afgewezen. Genereer hem opnieuw en keur hem daarna goed.</p>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => handleApproveOnderdeel(post.id, 'afbeelding_goedgekeurd')}
                      disabled={approveStatus === 'approving' || isBusy}
                    >
                      {approveStatus === 'approving' ? 'Bezig...' : 'Goedkeuren'}
                    </button>{' '}
                    <button
                      type="button"
                      onClick={() => setShowImageRejectForm((prev) => !prev)}
                      disabled={approveStatus === 'approving' || isBusy}
                    >
                      Afwijzen
                    </button>
                  </>
                )}
                {approveStatus === 'error' && <p>{approveError}</p>}

                {showImageRejectForm && !post.afbeelding_afgewezen && (
                  <form
                    onSubmit={(event) => {
                      event.preventDefault()
                      const reason = imageRejectReasonInput.trim()
                      if (reason) handleRejectImage(post.id, reason)
                    }}
                    style={{ marginTop: '12px' }}
                  >
                    <label htmlFor={`afbeelding_reden_${post.id}`}>Wat moet er aan de afbeelding beter?</label>
                    <br />
                    <textarea
                      id={`afbeelding_reden_${post.id}`}
                      value={imageRejectReasonInput}
                      onChange={(event) => setImageRejectReasonInput(event.target.value)}
                      rows={3}
                      style={{ width: '100%', marginTop: '8px' }}
                    />
                    <br />
                    <button
                      type="submit"
                      disabled={approveStatus === 'approving' || imageRejectReasonInput.trim() === ''}
                    >
                      {approveStatus === 'approving' ? 'Bezig...' : 'Sla afwijzing op'}
                    </button>
                  </form>
                )}
              </div>
            )}
          </div>
        ) : post.image_status === 'failed' ? (
          <div>
            <p>{post.image_error || IMAGE_GENERATE_ERROR_MESSAGE}</p>
            <button type="button" onClick={() => handleGenerateImage(post.id)} disabled={isBusy}>
              Opnieuw proberen
            </button>
          </div>
        ) : (
          <button type="button" onClick={() => handleGenerateImage(post.id)} disabled={isBusy}>
            Genereer afbeelding
          </button>
        )}
      </div>
    )
  }

  function renderPostDetail(post) {
    const isPendingApproval = post.status === 'wacht_op_goedkeuring'

    return (
      <div style={detailStyle}>
        <p>
          <strong>Topic:</strong> {post.topic}
        </p>
        {post.angle && (
          <p>
            <strong>Angle:</strong> {post.angle}
          </p>
        )}
        {post.hook_direction && (
          <p>
            <strong>Hook:</strong> {post.hook_direction}
          </p>
        )}
        {post.cta_goal && (
          <p>
            <strong>CTA:</strong> {post.cta_goal}
          </p>
        )}
        <p>
          <strong>Funnel stage:</strong> {capitalize(post.funnel_stage)}
        </p>
        <p>
          <strong>Content pillar:</strong> {post.content_pillar}
        </p>
        <p>
          <strong>Format:</strong> {capitalize(post.format)}
        </p>

        {!post.caption ? (
          <div style={{ marginTop: '12px' }}>
            <button
              type="button"
              onClick={() => handleGenerateCaption(post.id)}
              disabled={generateStatus === 'generating'}
            >
              {generateStatus === 'generating'
                ? 'Bezig met genereren... (dit kan 10-30 seconden duren)'
                : 'Genereer caption'}
            </button>
            {generateStatus === 'error' && <p>{generateError}</p>}
          </div>
        ) : (
          <div style={{ marginTop: '12px' }}>
            <h3>Caption</h3>
            <p style={{ whiteSpace: 'pre-wrap' }}>{post.caption}</p>
            {post.hashtags && <p style={{ fontSize: '0.85em', color: 'var(--text)' }}>{post.hashtags}</p>}

            {!['gepland', 'geplaatst'].includes(post.status) && (
              <div style={{ marginTop: '12px' }}>
                <button
                  type="button"
                  onClick={() => handleGenerateCaption(post.id)}
                  disabled={generateStatus === 'generating'}
                >
                  {generateStatus === 'generating' ? 'Bezig met genereren...' : 'Opnieuw genereren'}
                </button>
                {generateStatus === 'error' && <p>{generateError}</p>}
              </div>
            )}

            {isPendingApproval && !post.caption_goedgekeurd && (
              <div style={{ marginTop: '12px' }}>
                {post.caption_afgewezen ? (
                  <p>Caption afgewezen. Genereer hem opnieuw en keur hem daarna goed.</p>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => handleApproveOnderdeel(post.id, 'caption_goedgekeurd')}
                      disabled={approveStatus === 'approving'}
                    >
                      {approveStatus === 'approving' ? 'Bezig...' : 'Goedkeuren'}
                    </button>{' '}
                    <button type="button" onClick={() => setShowRejectForm((prev) => !prev)}>
                      Afwijzen
                    </button>
                  </>
                )}
                {approveStatus === 'error' && <p>{approveError}</p>}

                {showRejectForm && (
                  <form
                    onSubmit={(event) => handleSubmitRejection(event, post.id)}
                    style={{ marginTop: '12px' }}
                  >
                    <label htmlFor={`rejection_reason_${post.id}`}>Wat moet er worden aangepast?</label>
                    <br />
                    <textarea
                      id={`rejection_reason_${post.id}`}
                      value={rejectReasonInput}
                      onChange={(event) => setRejectReasonInput(event.target.value)}
                      rows={3}
                      style={{ width: '100%', marginTop: '8px' }}
                    />
                    <br />
                    <button
                      type="submit"
                      disabled={rejectStatus === 'rejecting' || rejectReasonInput.trim() === ''}
                    >
                      {rejectStatus === 'rejecting' ? 'Bezig...' : 'Sla afwijzing op'}
                    </button>
                    {rejectStatus === 'error' && <p>{rejectError}</p>}
                  </form>
                )}
              </div>
            )}
          </div>
        )}

        {renderImageSection(post)}
        {renderScheduleSection(post)}

        {['gepland', 'geplaatst'].includes(post.status) && (
          <div style={{ marginTop: '12px' }}>
            <Link to={`/dashboard/advertenties?post=${post.id}`}>Maak advertentievoorstel</Link>
          </div>
        )}
      </div>
    )
  }

  function renderScheduleSection(post) {
    return (
      <div style={{ marginTop: '12px' }}>
        <h3>Planning</h3>

        <button
          type="button"
          onClick={() => handleProposeSchedule(post)}
          disabled={scheduleStatus === 'suggesting' || scheduleStatus === 'confirming'}
        >
          {scheduleStatus === 'suggesting' ? 'Voorstel wordt opgehaald...' : 'Planning voorstellen'}
        </button>

        {scheduleWarning && <p role="alert" style={{ marginTop: '8px' }}>{scheduleWarning}</p>}

        {scheduleStatus === 'error' && (
          <div>
            <p>{scheduleError}</p>
            <button
              type="button"
              onClick={() =>
                scheduleFailedStep === 'save'
                  ? handleConfirmSchedule(post.id)
                  : fetchScheduleSuggestion(post.id)
              }
            >
              Opnieuw proberen
            </button>
          </div>
        )}

        {(scheduleStatus === 'ready' || scheduleStatus === 'confirming') && (
          <div>
            {post.schedule_suggestion_reason && (
              <p style={{ fontSize: '0.85em', color: 'var(--text)' }}>
                AI-advies: {post.schedule_suggestion_reason}
              </p>
            )}
            <input
              type="datetime-local"
              value={scheduleInput}
              onChange={(event) => {
                setScheduleInput(event.target.value)
                setScheduleWarning('')
              }}
              disabled={scheduleStatus === 'confirming'}
            />
            <div style={{ marginTop: '8px' }}>
              <button
                type="button"
                onClick={() => handleConfirmSchedule(post.id)}
                disabled={scheduleStatus === 'confirming' || !scheduleInput}
              >
                {scheduleStatus === 'confirming'
                  ? 'Bezig...'
                  : post.status === 'gepland'
                  ? 'Planning bijwerken'
                  : 'Bevestig planning'}
              </button>
            </div>
            {post.status === 'gepland' && <p>Post staat gepland.</p>}
          </div>
        )}
      </div>
    )
  }

  function renderPostCard(post) {
    const isExpanded = expandedPostId === post.id

    return (
      <div key={post.id} style={cardStyle}>
        <p
          style={{ fontWeight: 600, margin: 0, cursor: 'pointer' }}
          onClick={() => handleTogglePost(post.id)}
        >
          {post.topic}
          <FunnelStageBadge funnelStage={post.funnel_stage} />
          <PostStatusBadge status={post.status} />
        </p>
        {isExpanded && renderPostDetail(post)}
      </div>
    )
  }

  function renderContent() {
    if (loading) {
      return <p>Laden...</p>
    }

    if (!websiteChannel) {
      return (
        <p>
          Er is nog geen website gekoppeld. Koppel eerst een website op de{' '}
          <Link to="/dashboard/kanalen">Kanalen-pagina</Link>.
        </p>
      )
    }

    if (posts.length === 0) {
      return (
        <p>
          Nog geen contentplan goedgekeurd. Genereer en keur eerst een strategie goed op de{' '}
          <Link to="/dashboard/strategie">Strategie-pagina</Link>.
        </p>
      )
    }

    return <div>{posts.map((post) => renderPostCard(post))}</div>
  }

  return (
    <div>
      <h1>Contentkalender</h1>
      {renderContent()}
    </div>
  )
}
