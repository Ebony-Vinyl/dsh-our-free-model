    exports.apply = apply
    exports.inject = inject
    exports.name = 'our-free-model'
    // Headless test seams use the same stub React as scripts/client-lint.mjs.
    exports.__test = { parseSafeHtml, safeUrl, sanitizeStyle, htmlToDom, buildHeatCells, Heatmap, ChannelsPage, LeaderboardPage, SubagentAllowlistTools, UpgradePanel, useEacLogin, EacAuth, PicksPage, RecoCard, FeedbackPage, DICT, useChannelRpc, Shell, SubscriptionsPage, Disclaimer, OptionalWorkbenchPanel, NativeExtensionPagesPanel, CSS, reloadNoticePlan, announceReloadNotice, LaneLockBanner, Switch, ChannelCard, ago, until, showUpdateToast, showUpdatePrompt, updatePromptDue, dismissUpdatePrompt }
    return module.exports
  },
})
