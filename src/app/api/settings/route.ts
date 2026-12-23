import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getCurrentAuth } from '@/lib/request-auth';
import {
  DEFAULT_SETTINGS,
  normalizeAppSettings,
  normalizeBoolean,
  normalizeChatModelProvider,
  normalizeChatPlatform,
  normalizeContextLength,
  normalizeHuggingFaceBaseUrl,
  normalizeOllamaHost,
  normalizeOllamaKeepAlive,
  normalizeOllamaUseModelDefaultContext,
  normalizeOllamaUseModelDefaultTemperature,
  normalizeImageGenProvider,
  normalizeImageGenBaseUrl,
  normalizeWorkspaceToolBaseUrl,
  normalizeWorkspaceToolAllowedPaths,
  normalizeWorkspaceToolFileAccessMode,
  normalizeWorkspaceToolFileWriteMode,
  normalizeWorkspaceToolProvider,
  normalizeWorkspaceToolPromptTier,
  normalizeWorkspaceToolCodeExecutionMode,
  normalizeWorkspaceToolBrowserMode,
  normalizeWorkspaceToolAutomationExecutionMaxRunsPerHour,
  normalizeWorkspaceToolAutomationExecutionModel,
  normalizeWorkspaceToolFavoriteModels,
  normalizeWorkspaceToolUwafBrowserMode,
  normalizeWorkspaceToolUwafDefaultMode,
  normalizeWorkspaceToolHostAccessMode,
  normalizeRagMode,
  normalizeRagModel,
  normalizeShellExecutionMode,
  normalizeShellExecutionTarget,
  normalizeShellHostAllowedRoots,
  normalizeShellHostAllowedEnvVars,
  normalizeShellHostMaxTimeoutMs,
  normalizeShellHostMaxOutputBytes,
  normalizeTemperature,
  normalizeString,
  normalizeCoderApprovalMode,
  normalizeCoderContextLength,
  normalizeCoderDelegateModel,
  normalizeCoderToolSearchThreshold,
  normalizeCoderWorkspace,
  normalizeCoderTheme,
  normalizeCoderThemeAccent,
  LEGACY_DEFAULT_SYSTEM_PROMPT,
} from '@/lib/settings';
import {
  normalizeMaxToolRoundsPerTurn,
  normalizeSessionAutoContinueMaxSteps,
  normalizeSessionAutoContinueMode,
  normalizeSessionPreserveTurns,
  normalizeSessionSummaryTargetTokens,
} from '@/lib/session-intelligence';
import { buildEffectiveWorkspaceToolAccess } from '@/lib/workspace-tool-tool-access';
import { normalizeTheme } from '@/lib/theme-options';
import { reindexDocumentsIfModelChanged } from '@/lib/rag-queue';
import { getCoderUncensoredContextStatus, syncCoderUncensoredContext } from '@/lib/coder-uncensored-sync';

interface SettingsBody {
  chatPlatform?: unknown;
  chatModel?: unknown;
  chatModelProvider?: unknown;
  huggingFaceBaseUrl?: unknown;
  modelKeepAlive?: unknown;
  ollamaKeepAlive?: unknown;
  exclusiveOllamaModels?: unknown;
  workspaceToolProvider?: unknown;
  workspaceToolModel?: unknown;
  workspaceToolVisionModel?: unknown;
  workspaceToolPromptTier?: unknown;
  workspaceToolBaseUrl?: unknown;
  shellExecutionTarget?: unknown;
  shellExecutionMode?: unknown;
  shellAllowedCommands?: unknown;
  shellHostAllowedRoots?: unknown;
  shellHostAllowedEnvVars?: unknown;
  shellHostMaxTimeoutMs?: unknown;
  shellHostMaxOutputBytes?: unknown;
  ragModel?: unknown;
  ragMode?: unknown;
  ollamaHost?: unknown;
  systemPrompt?: unknown;
  temperature?: unknown;
  ollamaUseModelDefaultTemperature?: unknown;
  contextLength?: unknown;
  ollamaUseModelDefaultContext?: unknown;
  theme?: unknown;
  workspaceToolPersonaTemplate?: unknown;
  workspaceToolPersonaName?: unknown;
  workspaceToolPersonaTone?: unknown;
  workspaceToolPersonaExpertise?: unknown;
  workspaceToolPersonaBoundaries?: unknown;
  workspaceToolPersonaOperatingInstructions?: unknown;
  workspaceToolUserProfileName?: unknown;
  workspaceToolUserProfileRole?: unknown;
  workspaceToolUserProfilePreferences?: unknown;
  workspaceToolUserProfileContext?: unknown;
  workspaceToolFileAccessMode?: unknown;
  workspaceToolAllowedPaths?: unknown;
  workspaceToolFileWriteMode?: unknown;
  workspaceToolWritablePaths?: unknown;
  workspaceToolHostAccessMode?: unknown;
  workspaceToolCodeExecutionMode?: unknown;
  workspaceToolBrowserMode?: unknown;
  workspaceToolUwafBrowserMode?: unknown;
  workspaceToolUwafScreenshots?: unknown;
  workspaceToolUwafDefaultMode?: unknown;
  workspaceToolUwafLiveBrowser?: unknown;
  workspaceToolAutomationExecutionEnabled?: unknown;
  workspaceToolAutomationExecutionModel?: unknown;
  workspaceToolAutomationExecutionMaxRunsPerHour?: unknown;
  workspaceToolAutomationExecutionAttachWorkspace?: unknown;
  workspaceToolAutomationExecutionAttachMemory?: unknown;
  workspaceToolSessionAutoContinueDefault?: unknown;
  workspaceToolSessionAutoContinueMaxSteps?: unknown;
  workspaceToolMaxToolRoundsPerTurn?: unknown;
  workspaceToolSessionSummariesEnabled?: unknown;
  workspaceToolSessionSummaryTargetTokens?: unknown;
  workspaceToolSessionPreserveTurns?: unknown;
  workspaceToolSessionAnalyticsEnabled?: unknown;
  workspaceToolSessionBranchingEnabled?: unknown;
  ragEnabled?: unknown;
  ragTopK?: unknown;
  ollamaUseCloudApi?: unknown;
  ollamaApiKey?: unknown;
  firecrawlApiKey?: unknown;
  imageGenProvider?: unknown;
  imageGenBaseUrl?: unknown;
  imageGenModel?: unknown;
  imageGenClipType?: unknown;
  imageGenClipName?: unknown;
  imageGenVaeName?: unknown;
  hfToken?: unknown;
  workspaceToolFavoriteModels?: unknown;
  coderModel?: unknown;
  coderBaseUrl?: unknown;
  coderApiKey?: unknown;
  coderApprovalMode?: unknown;
  coderContextLength?: unknown;
  coderToolSearchThreshold?: unknown;
  coderWorkspace?: unknown;
  coderToolsEnabled?: unknown;
  coderVisionModel?: unknown;
  coderWriterModel?: unknown;
  coderUiModel?: unknown;
  coderUncensored?: unknown;
  coderTheme?: unknown;
  coderThemeAccent?: unknown;
}

// GET: Return user settings (create defaults if none exist)
export async function GET() {
  try {
    const auth = await getCurrentAuth();
    if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    let settings = await prisma.userSettings.findUnique({ where: { userId: auth.user.id } });

    if (!settings) {
      settings = await prisma.userSettings.create({
        data: { userId: auth.user.id, ...DEFAULT_SETTINGS }
      });
    }

    const normalized = normalizeAppSettings(settings)
    const coderContext = auth.user.role === 'ADMIN' ? await getCoderUncensoredContextStatus() : null
    return NextResponse.json({
      ...normalized,
      coderUncensored: coderContext?.enabled ?? normalized.coderUncensored,
      coderUncensoredApplied: coderContext?.applied ?? null,
      ollamaApiKey: '',
      firecrawlApiKey: '',
      coderApiKey: '', // scrubbed
      hfToken: '',
      permissions: auth.permissions,
      effectiveToolAccess: buildEffectiveWorkspaceToolAccess(normalized, auth.permissions),
    });
  } catch (error) {
    console.error('Settings GET error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// POST: Save user settings
export async function POST(req: Request) {
  try {
    const auth = await getCurrentAuth();
    if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json() as SettingsBody;
    if (Object.prototype.hasOwnProperty.call(body, 'coderUncensored') && auth.user.role !== 'ADMIN') {
      return NextResponse.json({ error: 'Coder context settings require administrator access.' }, { status: 403 });
    }

    // Whitelist only known fields
    const data: Partial<typeof DEFAULT_SETTINGS> = {};
    if (body.chatPlatform !== undefined) data.chatPlatform = normalizeChatPlatform(body.chatPlatform);
    if (body.chatModel !== undefined) data.chatModel = String(body.chatModel);
    if (body.chatModelProvider !== undefined) data.chatModelProvider = normalizeChatModelProvider(body.chatModelProvider);
    if (body.huggingFaceBaseUrl !== undefined) data.huggingFaceBaseUrl = normalizeHuggingFaceBaseUrl(body.huggingFaceBaseUrl);
    if (Object.prototype.hasOwnProperty.call(body, 'modelKeepAlive')) {
      const enabled = normalizeBoolean(body.modelKeepAlive, DEFAULT_SETTINGS.modelKeepAlive);
      data.modelKeepAlive = enabled;
      if (!enabled) data.ollamaKeepAlive = '0';
    }
    if (Object.prototype.hasOwnProperty.call(body, 'ollamaKeepAlive') && data.modelKeepAlive !== false) {
      const keepAlive = normalizeOllamaKeepAlive(body.ollamaKeepAlive);
      data.ollamaKeepAlive = keepAlive === '0' ? DEFAULT_SETTINGS.ollamaKeepAlive : keepAlive;
    }
    if (body.exclusiveOllamaModels !== undefined) data.exclusiveOllamaModels = normalizeBoolean(body.exclusiveOllamaModels);
    if (body.workspaceToolProvider !== undefined) data.workspaceToolProvider = normalizeWorkspaceToolProvider(body.workspaceToolProvider);
    if (body.workspaceToolModel !== undefined) data.workspaceToolModel = String(body.workspaceToolModel);
    if (body.workspaceToolVisionModel !== undefined) data.workspaceToolVisionModel = String(body.workspaceToolVisionModel).trim();
    if (body.workspaceToolPromptTier !== undefined) data.workspaceToolPromptTier = normalizeWorkspaceToolPromptTier(body.workspaceToolPromptTier);
    if (body.workspaceToolBaseUrl !== undefined) data.workspaceToolBaseUrl = normalizeWorkspaceToolBaseUrl(body.workspaceToolBaseUrl);
    if (body.shellExecutionTarget !== undefined) data.shellExecutionTarget = normalizeShellExecutionTarget(body.shellExecutionTarget);
    if (body.ragModel !== undefined) data.ragModel = normalizeRagModel(body.ragModel);
    if (body.ragMode !== undefined) data.ragMode = normalizeRagMode(body.ragMode);
    if (body.ollamaHost !== undefined) data.ollamaHost = normalizeOllamaHost(body.ollamaHost);
    if (body.systemPrompt !== undefined) {
      const systemPrompt = String(body.systemPrompt);
      data.systemPrompt = systemPrompt.trim() === LEGACY_DEFAULT_SYSTEM_PROMPT ? '' : systemPrompt;
    }
    if (body.temperature !== undefined) data.temperature = normalizeTemperature(body.temperature);
    if (Object.prototype.hasOwnProperty.call(body, 'ollamaUseModelDefaultTemperature')) {
      data.ollamaUseModelDefaultTemperature = normalizeOllamaUseModelDefaultTemperature(body.ollamaUseModelDefaultTemperature);
    }
    if (body.contextLength !== undefined) data.contextLength = normalizeContextLength(body.contextLength);
    if (Object.prototype.hasOwnProperty.call(body, 'ollamaUseModelDefaultContext')) {
      data.ollamaUseModelDefaultContext = normalizeOllamaUseModelDefaultContext(
        body.ollamaUseModelDefaultContext,
        body.contextLength !== undefined
          ? normalizeContextLength(body.contextLength)
          : DEFAULT_SETTINGS.contextLength,
      );
    }
    if (body.theme !== undefined) data.theme = normalizeTheme(body.theme);
    if (body.workspaceToolPersonaTemplate !== undefined) data.workspaceToolPersonaTemplate = normalizeString(body.workspaceToolPersonaTemplate);
    if (body.workspaceToolPersonaName !== undefined) data.workspaceToolPersonaName = normalizeString(body.workspaceToolPersonaName);
    if (body.workspaceToolPersonaTone !== undefined) data.workspaceToolPersonaTone = normalizeString(body.workspaceToolPersonaTone);
    if (body.workspaceToolPersonaExpertise !== undefined) data.workspaceToolPersonaExpertise = normalizeString(body.workspaceToolPersonaExpertise);
    if (body.workspaceToolPersonaBoundaries !== undefined) data.workspaceToolPersonaBoundaries = normalizeString(body.workspaceToolPersonaBoundaries);
    if (body.workspaceToolPersonaOperatingInstructions !== undefined) data.workspaceToolPersonaOperatingInstructions = normalizeString(body.workspaceToolPersonaOperatingInstructions);
    if (body.workspaceToolUserProfileName !== undefined) data.workspaceToolUserProfileName = normalizeString(body.workspaceToolUserProfileName);
    if (body.workspaceToolUserProfileRole !== undefined) data.workspaceToolUserProfileRole = normalizeString(body.workspaceToolUserProfileRole);
    if (body.workspaceToolUserProfilePreferences !== undefined) data.workspaceToolUserProfilePreferences = normalizeString(body.workspaceToolUserProfilePreferences);
    if (body.workspaceToolUserProfileContext !== undefined) data.workspaceToolUserProfileContext = normalizeString(body.workspaceToolUserProfileContext);
    if (body.shellExecutionMode !== undefined) data.shellExecutionMode = normalizeShellExecutionMode(body.shellExecutionMode);
    if (body.shellAllowedCommands !== undefined) data.shellAllowedCommands = normalizeString(body.shellAllowedCommands);
    if (body.shellHostAllowedRoots !== undefined) data.shellHostAllowedRoots = normalizeShellHostAllowedRoots(body.shellHostAllowedRoots);
    if (body.shellHostAllowedEnvVars !== undefined) data.shellHostAllowedEnvVars = normalizeShellHostAllowedEnvVars(body.shellHostAllowedEnvVars);
    if (body.shellHostMaxTimeoutMs !== undefined) data.shellHostMaxTimeoutMs = normalizeShellHostMaxTimeoutMs(body.shellHostMaxTimeoutMs);
    if (body.shellHostMaxOutputBytes !== undefined) data.shellHostMaxOutputBytes = normalizeShellHostMaxOutputBytes(body.shellHostMaxOutputBytes);
    if (body.workspaceToolFileAccessMode !== undefined) data.workspaceToolFileAccessMode = normalizeWorkspaceToolFileAccessMode(body.workspaceToolFileAccessMode);
    if (body.workspaceToolAllowedPaths !== undefined) data.workspaceToolAllowedPaths = normalizeWorkspaceToolAllowedPaths(body.workspaceToolAllowedPaths);
    if (body.workspaceToolFileWriteMode !== undefined) data.workspaceToolFileWriteMode = normalizeWorkspaceToolFileWriteMode(body.workspaceToolFileWriteMode);
    if (body.workspaceToolWritablePaths !== undefined) data.workspaceToolWritablePaths = normalizeWorkspaceToolAllowedPaths(body.workspaceToolWritablePaths);
    if (body.workspaceToolHostAccessMode !== undefined) data.workspaceToolHostAccessMode = normalizeWorkspaceToolHostAccessMode(body.workspaceToolHostAccessMode);
    if (body.workspaceToolCodeExecutionMode !== undefined) data.workspaceToolCodeExecutionMode = normalizeWorkspaceToolCodeExecutionMode(body.workspaceToolCodeExecutionMode);
    if (body.workspaceToolBrowserMode !== undefined) data.workspaceToolBrowserMode = normalizeWorkspaceToolBrowserMode(body.workspaceToolBrowserMode);
    if (body.workspaceToolUwafBrowserMode !== undefined) data.workspaceToolUwafBrowserMode = normalizeWorkspaceToolUwafBrowserMode(body.workspaceToolUwafBrowserMode);
    if (Object.prototype.hasOwnProperty.call(body, 'workspaceToolUwafScreenshots')) data.workspaceToolUwafScreenshots = false;
    if (body.workspaceToolUwafDefaultMode !== undefined) data.workspaceToolUwafDefaultMode = normalizeWorkspaceToolUwafDefaultMode(body.workspaceToolUwafDefaultMode);
    if (Object.prototype.hasOwnProperty.call(body, 'workspaceToolUwafLiveBrowser')) data.workspaceToolUwafLiveBrowser = normalizeBoolean(body.workspaceToolUwafLiveBrowser);
    if (Object.prototype.hasOwnProperty.call(body, 'workspaceToolAutomationExecutionEnabled')) {
      data.workspaceToolAutomationExecutionEnabled = normalizeBoolean(body.workspaceToolAutomationExecutionEnabled);
    }
    if (body.workspaceToolAutomationExecutionModel !== undefined) {
      data.workspaceToolAutomationExecutionModel = normalizeWorkspaceToolAutomationExecutionModel(body.workspaceToolAutomationExecutionModel);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'workspaceToolAutomationExecutionMaxRunsPerHour')) {
      data.workspaceToolAutomationExecutionMaxRunsPerHour = normalizeWorkspaceToolAutomationExecutionMaxRunsPerHour(
        body.workspaceToolAutomationExecutionMaxRunsPerHour
      );
    }
    if (Object.prototype.hasOwnProperty.call(body, 'workspaceToolAutomationExecutionAttachWorkspace')) {
      data.workspaceToolAutomationExecutionAttachWorkspace = normalizeBoolean(body.workspaceToolAutomationExecutionAttachWorkspace);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'workspaceToolAutomationExecutionAttachMemory')) {
      data.workspaceToolAutomationExecutionAttachMemory = normalizeBoolean(body.workspaceToolAutomationExecutionAttachMemory);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'workspaceToolSessionAutoContinueDefault')) {
      data.workspaceToolSessionAutoContinueDefault = normalizeSessionAutoContinueMode(body.workspaceToolSessionAutoContinueDefault);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'workspaceToolSessionAutoContinueMaxSteps')) {
      data.workspaceToolSessionAutoContinueMaxSteps = normalizeSessionAutoContinueMaxSteps(
        body.workspaceToolSessionAutoContinueMaxSteps,
        DEFAULT_SETTINGS.workspaceToolSessionAutoContinueMaxSteps,
      );
    }
    if (Object.prototype.hasOwnProperty.call(body, 'workspaceToolMaxToolRoundsPerTurn')) {
      data.workspaceToolMaxToolRoundsPerTurn = normalizeMaxToolRoundsPerTurn(
        body.workspaceToolMaxToolRoundsPerTurn,
        DEFAULT_SETTINGS.workspaceToolMaxToolRoundsPerTurn,
      );
    }
    if (Object.prototype.hasOwnProperty.call(body, 'workspaceToolSessionSummariesEnabled')) {
      data.workspaceToolSessionSummariesEnabled = normalizeBoolean(body.workspaceToolSessionSummariesEnabled);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'workspaceToolSessionSummaryTargetTokens')) {
      data.workspaceToolSessionSummaryTargetTokens = normalizeSessionSummaryTargetTokens(
        body.workspaceToolSessionSummaryTargetTokens,
        DEFAULT_SETTINGS.workspaceToolSessionSummaryTargetTokens,
      );
    }
    if (Object.prototype.hasOwnProperty.call(body, 'workspaceToolSessionPreserveTurns')) {
      data.workspaceToolSessionPreserveTurns = normalizeSessionPreserveTurns(
        body.workspaceToolSessionPreserveTurns,
        DEFAULT_SETTINGS.workspaceToolSessionPreserveTurns,
      );
    }
    if (Object.prototype.hasOwnProperty.call(body, 'workspaceToolSessionAnalyticsEnabled')) {
      data.workspaceToolSessionAnalyticsEnabled = normalizeBoolean(body.workspaceToolSessionAnalyticsEnabled);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'workspaceToolSessionBranchingEnabled')) {
      data.workspaceToolSessionBranchingEnabled = normalizeBoolean(body.workspaceToolSessionBranchingEnabled);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'ragEnabled')) data.ragEnabled = normalizeBoolean(body.ragEnabled);
    if (Object.prototype.hasOwnProperty.call(body, 'ollamaUseCloudApi')) data.ollamaUseCloudApi = normalizeBoolean(body.ollamaUseCloudApi);
    if (body.ollamaApiKey !== undefined) data.ollamaApiKey = String(body.ollamaApiKey);
    if (body.firecrawlApiKey !== undefined) data.firecrawlApiKey = String(body.firecrawlApiKey).trim();
    if (body.imageGenProvider !== undefined) data.imageGenProvider = normalizeImageGenProvider(body.imageGenProvider);
    if (body.imageGenBaseUrl !== undefined) data.imageGenBaseUrl = normalizeImageGenBaseUrl(body.imageGenBaseUrl);
    if (body.imageGenModel !== undefined) data.imageGenModel = String(body.imageGenModel);
    if (body.imageGenClipType !== undefined) data.imageGenClipType = String(body.imageGenClipType);
    if (body.imageGenClipName !== undefined) data.imageGenClipName = String(body.imageGenClipName);
    if (body.imageGenVaeName !== undefined) data.imageGenVaeName = String(body.imageGenVaeName);
    if (body.hfToken !== undefined) data.hfToken = String(body.hfToken);
    if (Object.prototype.hasOwnProperty.call(body, 'ragTopK')) {
      const parsed = Number(body.ragTopK);
      // -1 means full access mode
      if (parsed === -1) {
        data.ragTopK = -1;
      } else if (Number.isFinite(parsed) && parsed >= 1) {
        data.ragTopK = Math.round(parsed);
      } else {
        data.ragTopK = 8;
      }
    }
    if (body.coderModel !== undefined) data.coderModel = String(body.coderModel).trim();
    if (body.coderBaseUrl !== undefined) data.coderBaseUrl = String(body.coderBaseUrl).trim();
    if (body.coderApiKey !== undefined) data.coderApiKey = String(body.coderApiKey).trim();
    if (body.coderApprovalMode !== undefined) data.coderApprovalMode = normalizeCoderApprovalMode(body.coderApprovalMode);
    if (body.coderContextLength !== undefined) data.coderContextLength = normalizeCoderContextLength(body.coderContextLength);
    if (body.coderToolSearchThreshold !== undefined) {
      data.coderToolSearchThreshold = normalizeCoderToolSearchThreshold(body.coderToolSearchThreshold);
    }
    if (body.coderWorkspace !== undefined) data.coderWorkspace = normalizeCoderWorkspace(body.coderWorkspace);
    if (Object.prototype.hasOwnProperty.call(body, 'coderToolsEnabled')) {
      data.coderToolsEnabled = normalizeBoolean(body.coderToolsEnabled, DEFAULT_SETTINGS.coderToolsEnabled);
    }
    if (body.coderVisionModel !== undefined) data.coderVisionModel = normalizeCoderDelegateModel(body.coderVisionModel);
    if (body.coderWriterModel !== undefined) data.coderWriterModel = normalizeCoderDelegateModel(body.coderWriterModel);
    if (body.coderUiModel !== undefined) data.coderUiModel = normalizeCoderDelegateModel(body.coderUiModel);
    if (Object.prototype.hasOwnProperty.call(body, 'coderUncensored')) {
      data.coderUncensored = normalizeBoolean(body.coderUncensored, DEFAULT_SETTINGS.coderUncensored);
    }
    if (body.coderTheme !== undefined) data.coderTheme = normalizeCoderTheme(body.coderTheme);
    if (body.coderThemeAccent !== undefined) data.coderThemeAccent = normalizeCoderThemeAccent(body.coderThemeAccent);
    if (body.workspaceToolFavoriteModels !== undefined) {
      // Stored as a JSON-encoded string in the column; normalized (deduped,
      // capped, control-char-stripped) on the way in and out.
      data.workspaceToolFavoriteModels = JSON.stringify(normalizeWorkspaceToolFavoriteModels(body.workspaceToolFavoriteModels));
    }

    // Apply the shared Coder context before persisting the toggle. A failed
    // runtime update must not leave the UI claiming that uncensored mode is on.
    const toggledCoderContext = Object.prototype.hasOwnProperty.call(body, 'coderUncensored');
    let previousCoderUncensored = false;
    let uncensoredSyncPending = 0;
    if (toggledCoderContext) {
      const previous = await prisma.userSettings.findUnique({ where: { userId: auth.user.id } });
      previousCoderUncensored = previous?.coderUncensored ?? DEFAULT_SETTINGS.coderUncensored;
      const sync = await syncCoderUncensoredContext(data.coderUncensored === true);
      if (!sync.ok) {
        return NextResponse.json({ error: sync.error || 'Could not apply uncensored mode to Coder.' }, { status: 502 });
      }
      uncensoredSyncPending = sync.pendingSessions || 0;
    }

    let settings;
    try {
      settings = await prisma.userSettings.upsert({
        where: { userId: auth.user.id },
        update: data,
        create: { userId: auth.user.id, ...DEFAULT_SETTINGS, ...data }
      });
    } catch (error) {
      if (toggledCoderContext) await syncCoderUncensoredContext(previousCoderUncensored);
      throw error;
    }

    const normalized = normalizeAppSettings(settings)

    // Trigger re-indexing if the RAG model changed or if we switched back to semantic.
    const reindexResult = await reindexDocumentsIfModelChanged(auth.user.id, normalized.ragModel, {
      ragMode: normalized.ragMode as 'semantic' | 'keyword',
      ollamaHost: normalized.ollamaHost,
      ollamaApiKey: normalized.ollamaApiKey ?? '',
    })
    if (reindexResult.triggered > 0) {
      console.info(`Marked ${reindexResult.triggered} documents for re-indexing after RAG model change.`)
    }

    return NextResponse.json({
      ...normalized,
      ollamaApiKey: '',
      firecrawlApiKey: '',
      coderApiKey: '',
      hfToken: '', // scrubbed
      permissions: auth.permissions,
      effectiveToolAccess: buildEffectiveWorkspaceToolAccess(normalized, auth.permissions),
      reindexTriggered: reindexResult.triggered,
      reindexSkipped: reindexResult.skipped,
      uncensoredSyncPending,
    });
  } catch (error) {
    console.error('Settings POST error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
