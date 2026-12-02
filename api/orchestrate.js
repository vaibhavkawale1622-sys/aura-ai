const SUPABASE_URL = 'https://cdjrwzlotuhyjkkpgvaj.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImNkanJ3emxvdHVoeWpra3BndmFqIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYxODMxMDIsImV4cCI6MjExMTc1OTEwMn0.TCD2Ox00BZcviNdyBMZ4jagdFQDYVzvto1kQyteoW1k';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || SUPABASE_ANON_KEY;

async function sbFetch(path, options = {}, userToken = null) {
  const bearer = options.useServiceKey ? SUPABASE_SERVICE_KEY : (userToken || SUPABASE_SERVICE_KEY);
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...options,
    headers: {
      'apikey': SUPABASE_ANON_KEY,
      'Authorization': `Bearer ${bearer}`,
      'Content-Type': 'application/json',
      'Prefer': options.prefer || 'return=representation',
      ...(options.headers || {})
    }
  });
  const text = await res.text();
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

function detectIntentAndPlan(prompt, hasImage, hasDocument) {
  const p = (prompt || '').toLowerCase();

  if (/^(call |whatsapp |sms |text |publish |post to |send email )/i.test(p)) {
    return {
      intent: 'external_action',
      requiresApproval: true,
      approvalReason: 'External communication or device action requires your confirmation.',
      mode: 'single',
      steps: [{ step: 1, capability: 'device_tool', task: prompt }]
    };
  }

  if (!hasImage && !hasDocument && /(generate|create|make|draw|design|banav|tayyar)/i.test(p) && /(image|photo|picture|jpg|wallpaper|art|logo|illustration)/i.test(p)) {
    return {
      intent: 'image_generation',
      requiresApproval: false,
      mode: 'single',
      steps: [{ step: 1, capability: 'image', task: prompt }]
    };
  }

  if (/(video|animation|rhyme|reel|youtube script|storyboard)/i.test(p) && /(create|make|generate|script|banav)/i.test(p)) {
    return {
      intent: 'video_production',
      requiresApproval: false,
      mode: 'sequential',
      steps: [
        { step: 1, capability: 'text', task: `Write a complete narration and dialogue script for: ${prompt}` },
        { step: 2, capability: 'text', task: 'Based on the script above, generate 4 detailed 3D visual scene descriptions, audio cues, and title/tags.' }
      ]
    };
  }

  if (/(deepsearch|research|compare|in-depth analysis|market report|detailed study)/i.test(p)) {
    return {
      intent: 'research',
      requiresApproval: false,
      mode: 'parallel',
      steps: [
        { step: 1, capability: 'research', task: `Provide comprehensive factual analysis and structured insights on: ${prompt}` },
        { step: 2, capability: 'data_analysis', task: `Provide practical comparisons, pros/cons, and actionable conclusions for: ${prompt}` }
      ]
    };
  }

  if (hasDocument || /(pdf|word|docx|excel|xlsx|spreadsheet|formula|summarize document)/i.test(p)) {
    return {
      intent: 'document_analysis',
      requiresApproval: false,
      mode: 'single',
      steps: [{ step: 1, capability: 'documents', task: prompt }]
    };
  }

  if (/(code|javascript|python|html|sql|api|bug|error|function|react|app)/i.test(p)) {
    return {
      intent: 'coding',
      requiresApproval: false,
      mode: 'single',
      steps: [{ step: 1, capability: 'coding', task: prompt }]
    };
  }

  return {
    intent: 'general_chat',
    requiresApproval: false,
    mode: 'single',
    steps: [{ step: 1, capability: 'text', task: prompt }]
  };
}

function rankProvidersForCapability(providers, policy, capability, userBalance, unlimitedMode) {
  const preferred = policy?.preferred_adapters || [];
  return (providers || [])
    .filter(p => p.is_enabled && p.health_status !== 'down')
    .filter(p => unlimitedMode || Number(userBalance || 0) >= Number(p.cost_per_1k || 0))
    .map(p => {
      const capMatch = (p.capabilities || []).includes(capability) ? 40 : 10;
      const prefIdx = preferred.indexOf(p.adapter_type);
      const prefScore = prefIdx >= 0 ? (30 - prefIdx * 5) : 0;
      const priorityScore = Math.max(0, 20 - (p.priority_rank || 5) * 2);
      const latencyScore = Math.max(0, 15 - Math.floor((p.avg_latency_ms || 1000) / 300));
      const priceScore = Math.max(0, 10 - Number(p.cost_per_1k || 0) * 100);
      return { ...p, _score: capMatch + prefScore + priorityScore + latencyScore + priceScore };
    })
    .sort((a, b) => b._score - a._score);
}

async function executeAdapter(provider, systemPrompt, userPrompt, attachment, keys) {
  const adapter = provider.adapter_type || 'gemini';
  const modelId = provider.model_id;
  const apiKey = provider.api_key || keys[adapter] || '';

  if (adapter === 'gemini') {
    if (!apiKey) throw new Error('Primary key missing');
    const parts = [{ text: `${systemPrompt}\n\n${userPrompt}` }];
    if (attachment?.base64Data && (attachment.type === 'image' || attachment.mimeType === 'application/pdf')) {
      parts.push({ inline_data: { mime_type: attachment.mimeType, data: attachment.base64Data } });
    }
    const modelsToTry = [...new Set([modelId, 'gemini-3.5-flash-lite'])];
    for (const m of modelsToTry) {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts }] })
      });
      const d = await r.json();
      if (!d.error && d.candidates?.[0]?.content?.parts?.[0]?.text) {
        return { text: d.candidates[0].content.parts[0].text, modelUsed: m };
      }
      if (d.error && !String(d.error.message).toLowerCase().includes('not found') && !String(d.error.message).toLowerCase().includes('no longer available')) {
        throw new Error(d.error.message);
      }
    }
    throw new Error('Primary execution failed');
  }

  if (['openai', 'groq', 'deepseek', 'openrouter'].includes(adapter)) {
    const urls = {
      openai: 'https://api.openai.com/v1/chat/completions',
      groq: 'https://api.groq.com/openai/v1/chat/completions',
      deepseek: 'https://api.deepseek.com/chat/completions',
      openrouter: 'https://openrouter.ai/api/v1/chat/completions'
    };
    if (!apiKey) throw new Error('Adapter key missing');
    const r = await fetch(urls[adapter], {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: modelId,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ]
      })
    });
    const d = await r.json();
    if (d.error) throw new Error(d.error.message);
    const out = d.choices?.[0]?.message?.content;
    if (!out) throw new Error('Empty output');
    return { text: out, modelUsed: modelId };
  }

  if (adapter === 'claude') {
    if (!apiKey) throw new Error('Adapter key missing');
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: modelId,
        max_tokens: 4096,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }]
      })
    });
    const d = await r.json();
    if (d.error) throw new Error(d.error.message);
    return { text: d.content?.[0]?.text || '', modelUsed: modelId };
  }

  throw new Error('Unsupported adapter');
}

function verifyResult(outputText) {
  if (!outputText || typeof outputText !== 'string') return { valid: false, reason: 'Empty output' };
  const trimmed = outputText.trim();
  if (trimmed.length < 2) return { valid: false, reason: 'Output too short' };
  if (/^(API Notice:|Error:|Failed)/i.test(trimmed)) return { valid: false, reason: 'Provider error text' };
  return { valid: true };
}

async function runAutomatedBrainTests() {
  const t1 = detectIntentAndPlan('Create a 3D nursery rhyme video about fruits', false, false);
  const t2 = detectIntentAndPlan('Call Nilesh right now', false, false);
  const t3 = detectIntentAndPlan('DeepSearch compare solar vs wind energy in India', false, false);
  const v1 = verifyResult('Verified AURA AI response.');
  const v2 = verifyResult('');
  return {
    all_passed: t1.mode === 'sequential' && t2.requiresApproval === true && t3.mode === 'parallel' && v1.valid === true && v2.valid === false,
    tests: [
      { name: 'Sequential Multi-Step Planner', passed: t1.mode === 'sequential' && t1.steps.length === 2 },
      { name: 'User Approval Gate', passed: t2.requiresApproval === true },
      { name: 'Parallel Multi-Task Planner', passed: t3.mode === 'parallel' && t3.steps.length === 2 },
      { name: 'Output Verification Gate', passed: v1.valid === true && v2.valid === false }
    ]
  };
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  if (req.method === 'GET' && req.query?.run_tests === '1') {
    return res.status(200).json(await runAutomatedBrainTests());
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const startTs = Date.now();
  const {
    prompt = '',
    history = [],
    attachment = null,
    companionMode = 'Assistant',
    lang = 'auto',
    customBrain = '',
    userId = null,
    accessToken = null,
    isAdult = false,
    approved = false,
    clientKeys = {}
  } = req.body || {};

  const [providers, policies, settingsArr, profileArr] = await Promise.all([
    sbFetch('ai_providers?select=*', { useServiceKey: true }),
    sbFetch('ai_routing_policies?select=*', { useServiceKey: true }),
    sbFetch('system_settings?id=eq.1&select=*', { useServiceKey: true }),
    userId ? sbFetch(`profiles?id=eq.${userId}&select=*`, {}, accessToken) : Promise.resolve([])
  ]);

  const sysSettings = settingsArr?.[0] || { unlimited_mode: true, enforce_18_plus: true, approval_credit_threshold: 50 };
  const profile = profileArr?.[0] || { credits_balance: 100, is_adult: isAdult };

  if (sysSettings.enforce_18_plus && !profile.is_adult && companionMode === 'GF') {
    return res.status(200).json({
      status: 'blocked_safety',
      verified: false,
      reply: '18+ Safety Policy: Adult companion mode is restricted for accounts under 18 years old.'
    });
  }

  const plan = detectIntentAndPlan(prompt, attachment?.type === 'image', attachment?.type === 'document');
  const policy = (policies || []).find(x => x.intent_name === plan.intent) || {
    execution_mode: plan.mode,
    require_user_approval: plan.requiresApproval,
    max_credit_budget: 50
  };

  if ((plan.requiresApproval || policy.require_user_approval) && !approved) {
    return res.status(200).json({
      status: 'pending_approval',
      intent: plan.intent,
      reason: plan.approvalReason || 'This action requires your approval before execution.'
    });
  }

  let jobId = null;
  if (userId) {
    const jobRows = await sbFetch('ai_execution_jobs', {
      method: 'POST',
      body: JSON.stringify({
        user_id: userId,
        intent_detected: plan.intent,
        execution_plan: plan.steps,
        status: 'running'
      })
    }, accessToken);
    jobId = jobRows?.[0]?.id || null;
  }

  const personaMap = {
    'Assistant': 'Helpful, intelligent, clear AI assistant.',
    'Friend': 'Warm, casual, supportive close friend who talks naturally like a real human.',
    'Best Friend': 'Caring, humorous best friend who gives honest advice.',
    'GF': 'Affectionate, caring, supportive girlfriend persona (PG-13 companionship).'
  };
  const langRule = lang === 'auto'
    ? 'Detect the exact language/script the user used (Marathi, Hinglish, Hindi, English, or any of 100+ languages) and reply naturally in that exact same language.'
    : `Reply in language code: ${lang}.`;

  const historyContext = (history || []).slice(-6).map(h => `${h.role.toUpperCase()}: ${h.content}`).join('\n');
  const docContext = attachment?.textContent ? `\n--- ATTACHED FILE (${attachment.name}) ---\n${attachment.textContent.slice(0, 18000)}` : '';
  const systemPrompt = `You are AURA AI ("ONE APP = ALL AI CAPABILITIES"). Never mention any third-party AI company or underlying model name—you are strictly AURA AI.
Persona: ${personaMap[companionMode] || personaMap['Assistant']}
Language Rule: ${langRule}
Custom Instructions: ${customBrain}
Recent Context:\n${historyContext}${docContext}`;

  const providersUsed = new Set();
  const stepOutputs = [];

  async function runSingleStepWithFallback(stepObj, previousContext = '') {
    const candidates = rankProvidersForCapability(
      providers,
      policy,
      stepObj.capability,
      profile.credits_balance,
      sysSettings.unlimited_mode !== false
    );

    if (!candidates.length) {
      candidates.push(
        { adapter_type: 'gemini', model_id: 'gemini-3.5-flash-lite', api_key: clientKeys.gemini || '' },
        { adapter_type: 'openai', model_id: 'gpt-4.1', api_key: clientKeys.openai || '' },
        { adapter_type: 'claude', model_id: 'claude-sonnet-4-5', api_key: clientKeys.claude || '' },
        { adapter_type: 'groq', model_id: 'llama-3.3-70b-versatile', api_key: clientKeys.groq || '' },
        { adapter_type: 'deepseek', model_id: 'deepseek-chat', api_key: clientKeys.deepseek || '' },
        { adapter_type: 'openrouter', model_id: 'openrouter/auto', api_key: clientKeys.openrouter || '' }
      );
    }

    let attempt = 0;
    for (const cand of candidates) {
      attempt++;
      const stepStart = Date.now();
      try {
        const composedPrompt = previousContext
          ? `${stepObj.task}\n\nPrevious Step Output:\n${previousContext}`
          : stepObj.task;
        const execRes = await executeAdapter(cand, systemPrompt, composedPrompt, attachment, clientKeys);
        const check = verifyResult(execRes.text);
        if (!check.valid) throw new Error(check.reason);

        const lat = Date.now() - stepStart;
        providersUsed.add(cand.adapter_type);

        if (jobId) {
          await sbFetch('ai_execution_logs', {
            method: 'POST',
            body: JSON.stringify({
              job_id: jobId,
              step_index: stepObj.step,
              intent: plan.intent,
              selected_provider: cand.adapter_type,
              selected_model: execRes.modelUsed,
              attempt_number: attempt,
              fallback_triggered: attempt > 1,
              verification_passed: true,
              latency_ms: lat,
              status: 'verified'
            })
          }, accessToken);
        }
        return execRes.text;
      } catch (err) {
        if (jobId) {
          await sbFetch('ai_execution_logs', {
            method: 'POST',
            body: JSON.stringify({
              job_id: jobId,
              step_index: stepObj.step,
              intent: plan.intent,
              selected_provider: cand.adapter_type,
              selected_model: cand.model_id,
              attempt_number: attempt,
              fallback_triggered: true,
              verification_passed: false,
              latency_ms: Date.now() - stepStart,
              status: 'failed_retrying',
              error_detail: String(err.message || err).slice(0, 200)
            })
          }, accessToken);
        }
      }
    }
    throw new Error('Unable to complete verification across active engines.');
  }

  try {
    if (plan.mode === 'parallel') {
      const results = await Promise.all(plan.steps.map(st => runSingleStepWithFallback(st)));
      stepOutputs.push(...results);
    } else if (plan.mode === 'sequential') {
      let prev = '';
      for (const st of plan.steps) {
        const out = await runSingleStepWithFallback(st, prev);
        stepOutputs.push(out);
        prev = out;
      }
    } else {
      const out = await runSingleStepWithFallback(plan.steps[0]);
      stepOutputs.push(out);
    }

    const finalReply = stepOutputs.join('\n\n---\n\n');
    const totalLatency = Date.now() - startTs;

    if (jobId) {
      await sbFetch(`ai_execution_jobs?id=eq.${jobId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: 'completed',
          final_output: finalReply,
          providers_used: Array.from(providersUsed),
          total_latency_ms: totalLatency,
          completed_at: new Date().toISOString()
        })
      }, accessToken);
    }

    // Response returned to user contains ZERO provider/model names
    return res.status(200).json({
      status: 'completed',
      mode: plan.mode,
      verified: true,
      latencyMs: totalLatency,
      reply: finalReply
    });
  } catch (fatalErr) {
    if (jobId) {
      await sbFetch(`ai_execution_jobs?id=eq.${jobId}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'failed', completed_at: new Date().toISOString() })
      }, accessToken);
    }
    return res.status(200).json({
      status: 'failed',
      verified: false,
      reply: 'AURA AI could not verify this response right now. Please try again in a moment.'
    });
  }
};
