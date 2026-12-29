/**
 * Trae CN 3.4.44 `/api/agent/v5/generate` 请求模板。
 *
 * 模板取自 MIT 许可的 `magpie-community/plugins` 的 `packages/trae`（`v5template.json`，
 * 经 dsh-connect-trae PR #162 整理）；每次请求深拷贝后再替换动态字段，避免并发共享可变状态。
 */
export const TRAE_AGENT_V5_TEMPLATE_JSON = String.raw`
{
  "run_context": {
    "agent": {
      "agent_type": "solo_agent",
      "agent_id": "solo_agent",
      "agent_name": "Agent",
      "model_name": "PLACEHOLDER_MODEL",
      "config_name": "PLACEHOLDER_MODEL",
      "function": "solo_agent",
      "is_custom_model": false,
      "provider": "",
      "mode_type": 0,
      "config_source": 1,
      "access_type": 0
    },
    "capabilities": {
      "available_tool_list": [],
      "mcp_tool_names": {},
      "mcp_tools": [],
      "sub_session_agent_groups": {},
      "skills": [],
      "available_plugins": [],
      "connectors": [],
      "authorization_service_mode": "connector",
      "supports_server_skills": true,
      "mcp_folder_base_path": ""
    },
    "base_render_context": {
      "render_context": {
        "variables": "{\"agent_type\":\"solo_agent\",\"approvals_reviewer\":\"user\",\"assistant_onboarding_first_user_input\":false,\"assistant_onboarding_messages\":\"\",\"available_terminals\":\"\",\"available_terminals_count\":5,\"badge_clickable\":true,\"blacklist_commands\":\"rm, unlink, shred, del, erase, rd, rmdir, ri, Remove-Item, /find\\\\s.*(-delete|(-exec|-execdir|-ok)\\\\s+(rm|rmdir|unlink|shred|del))\\\\b/i, /\\\\[System\\\\.IO\\\\.\\\\w+\\\\]::Delete\\\\(.*\\\\)/i, /git\\\\s.*(-f|--hard|--fd|--force|-D|-d|--delete)\\\\b/i, /git\\\\s.*(filter-branch|filter-repo|rebase|restore|checkout|clean|stash\\\\s+(drop|clear))\\\\b/i, /(mysql[_\\\\-A-Za-z0-9]*|mariadb[_\\\\-A-Za-z0-9]*|psql|pg_[_\\\\-A-Za-z0-9]*|sqlplus|sqlcmd|mssql-cli|mongo[_\\\\-A-Za-z0-9]*|redis-cli|hbase|cqlsh)\\\\s+.*(alter|delete|drop|truncate|remove|del|destroy|purge|clear|flush|unlink|flushdb|flushall|hdel|srem|zrem).*/i, dd, truncate, mv, copy, xcopy, cpi, copy-item, mi, move, move-item, Set-Content, Out-File, kill, chmod, /mkfs.\\\\w+\\\\b/, /curl\\\\s.*\\\\|\\\\s*(bash|sh|zsh)/i, /wget\\\\s.*\\\\|\\\\s*(bash|sh|zsh)/i, /sudo\\\\s+(rm|chmod|chown|mkfs|dd|shred)/i, killall, pkill, chown\",\"chat_memory_folder\":\"\",\"computer_use_exec_version\":1,\"conversation_name\":\"New chat\",\"current_time\":\"20261227 03:34:46, Sunday, UTC+0\",\"date\":\"2026-12-27\",\"disable_prompt_selected_code\":false,\"empty_todo_list\":true,\"enable_dynamic_ui\":true,\"enable_dynamic_ui_with_user_preference\":true,\"enable_todo_list\":true,\"environment_context\":\"\",\"external_memory_context\":\"{\\\"schemaVersion\\\": 1, \\\"requestId\\\": \\\"PLACEHOLDER_USER_MESSAGE_ID\\\", \\\"settingsRevision\\\": 0, \\\"enabled\\\": false, \\\"status\\\": \\\"disabled\\\", \\\"text\\\": \\\"\\\"}\",\"finish_tool_name\":\"finish\",\"global_rule\":\"\",\"has_terminal_info\":true,\"home_dir\":\"/root\",\"input\":\"PLACEHOLDER_PROMPT\",\"is_command\":false,\"is_git_sandbox\":false,\"is_inline_chat\":false,\"is_remote_req\":false,\"is_solo_mode\":true,\"is_use_npmmirror\":\"false\",\"is_workspace_folder_changed\":false,\"is_worktree\":false,\"language_settings\":\"zh-cn\",\"locale\":\"en\",\"max_terminals_count\":5,\"os_version\":\"Windows 11 Pro for Workstations\",\"project_assistant_onboarding_first_user_input\":false,\"project_chat_memory_folder\":\"\",\"project_id_for_chat_memory\":\"\",\"project_name\":\"\",\"raw_input\":\"PLACEHOLDER_PROMPT\",\"response_can_be_text\":false,\"runtime_environment_context\":\"\",\"sandbox_mode_enabled\":\"false\",\"system_type\":\"Windows\",\"terminal_shell_type\":\"powershell5\",\"text_to_image_url\":\"https://trae-api-cn.mchost.guru/api/ide/v1/text_to_image\",\"unique_user_id\":\"PLACEHOLDER_UID\",\"upload_dir\":\"\",\"user_data_dir\":\"\",\"user_timezone\":\"Asia/Shanghai\",\"workspace_folder\":\"\",\"workspace_folders\":\"\",\"workspace_id\":\"\",\"workspace_path\":\"\",\"workspace_rule\":\"\"}"
      },
      "extra_config": {
        "enable_todo_list": true,
        "enable_core_memory": false,
        "enable_ask_user_question_tool_user_config": true,
        "enable_init_command_user_config": false,
        "enable_chat_memory_user_config": true,
        "hooks_configured": false,
        "enable_cloud_memory_client_config": false
      }
    },
    "observation": {
      "session_type": "side_chat"
    },
    "history_message_limit": 1000
  },
  "history_id_list": [],
  "input": {
    "user_message": {
      "messages": [
        {
          "type": "text",
          "text_content": "PLACEHOLDER_PROMPT"
        }
      ],
      "materials": {
        "references": {
          "current_file": null,
          "hash_files": null,
          "hash_codes": null,
          "hash_folder_paths": null,
          "hash_code_browser_selections": null,
          "hash_log_messages": null,
          "workspace_contexts": null,
          "selected_code_snippets": null,
          "terminal_selections": null,
          "unit_test_target": null,
          "user_interaction_contexts": null,
          "document_contexts": null,
          "search_reference_data": null,
          "code_language_environment": null,
          "file_changes_summary": null,
          "hash_folder_ls_paths": null,
          "lint_errors": null,
          "hash_rules": null,
          "file_changes_context": null,
          "resolved_slash_commands": null,
          "chat_memory_context": null,
          "user_uploaded_files": null,
          "user_comment_text_data": null,
          "user_comment_sheet_data": null,
          "hooks": null,
          "scheduled_task_context": null,
          "artifact_refs": null,
          "lark_doc_refs": null,
          "lark_contact_refs": null,
          "conversation_selections": null,
          "message_references": null
        },
        "chat_memory_context": {
          "user_profile": null,
          "project_memory": null,
          "recent_topics": []
        },
        "goal": {
          "reason": 4
        },
        "session_initial_items": null
      },
      "skill_list_changed": false
    }
  },
  "turn_context": {
    "todo_list": [],
    "explicit_skill_names": [],
    "is_user_retry": false,
    "todo_list_source": "todo"
  },
  "options": {
    "reasoning_effort_level": "high"
  },
  "render_state": {
    "current_mode": "",
    "plan_mode_activated": false,
    "notify_user_status": ""
  },
  "turn": {
    "user_message_id": "PLACEHOLDER_USER_MESSAGE_ID",
    "conversation_id": "PLACEHOLDER_CONVERSATION_ID",
    "agent_run_id": "arun_PLACEHOLDER_AGENT_RUN_ID"
  },
  "biz_context": {
    "repo_urls": null,
    "window_type": "Agent"
  },
  "compaction_capabilities": {
    "recovery": true,
    "precompute": true,
    "finish_idle_precompute": true,
    "sync_wait_async": true
  },
  "output_length_recovery_supported": true,
  "trustlayer_context": {}
}
`
