import type { PluginJsonValue, PluginToolContext, PluginToolResult } from "@cotree/plugin-sdk";
import { runApproveArticle, runArticleManage } from "./articles.js";
import { runAuditPagespeed } from "./audit-pagespeed.js";
import { runAuditRuntime } from "./audit-runtime.js";
import { runAuditStatic } from "./audit-static.js";
import { runDetectSite } from "./detect.js";
import { runSubmitIndexing } from "./indexing.js";
import { runPlanKeywords } from "./keywords.js";
import { runLinksCheck } from "./links.js";
import { runTrackMetrics } from "./metrics.js";
import { runPublishExecute } from "./publish.js";
import { runRedirectManage } from "./redirects.js";
import { runSeoReport } from "./report.js";
import { runSchedulePublish } from "./schedule.js";
import { SeoToolError, extractErrorCode, extractErrorMessage, failResult } from "./shared.js";
import { runVerifyRelease } from "./verify.js";
import { runWorkbenchSnapshot } from "./workbench.js";

type ToolHandler = (input: PluginJsonValue, context: PluginToolContext) => Promise<PluginToolResult>;

function wrapTool(handler: (input: unknown, context: PluginToolContext) => Promise<PluginToolResult>): ToolHandler {
  return async (input, context) => {
    try {
      context.signal.throwIfAborted();
      return await handler(input, context);
    } catch (error) {
      if (error instanceof SeoToolError) {
        return failResult(error.code, error.message, {
          recoverable: error.recoverable,
          remedy: error.remedy,
          output: error.output,
          uncertainty: error.uncertainty
        });
      }
      const code = extractErrorCode(error);
      const message = extractErrorMessage(error);
      return failResult(code, message, { recoverable: false });
    }
  };
}

export function createHandlers(): Record<string, ToolHandler> {
  return {
    detect_site: wrapTool(runDetectSite),
    audit_static: wrapTool(runAuditStatic),
    audit_runtime: wrapTool(runAuditRuntime),
    audit_pagespeed: wrapTool(runAuditPagespeed),
    article_manage: wrapTool(runArticleManage),
    approve_article: wrapTool(runApproveArticle),
    schedule_publish: wrapTool(runSchedulePublish),
    publish_execute: wrapTool(runPublishExecute),
    verify_release: wrapTool(runVerifyRelease),
    submit_indexing: wrapTool(runSubmitIndexing),
    plan_keywords: wrapTool(runPlanKeywords),
    redirect_manage: wrapTool(runRedirectManage),
    links_check: wrapTool(runLinksCheck),
    track_metrics: wrapTool(runTrackMetrics),
    report: wrapTool(runSeoReport),
    workbench_snapshot: wrapTool(runWorkbenchSnapshot)
  };
}
