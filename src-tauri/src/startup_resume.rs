//! Explicit restart handoff: reopen saved conversations, never replay prompts.
use std::sync::Arc;

pub fn start(tabs: Arc<crate::tabs::TabRegistry>) {
    let args: Vec<String> = std::env::args().collect();
    let mut ids: Vec<String> = args
        .windows(2)
        .filter(|pair| pair[0] == "--resume-session")
        .filter_map(|pair| {
            uuid::Uuid::parse_str(&pair[1])
                .ok()
                .map(|id| id.to_string())
        })
        .collect();
    ids.sort();
    ids.dedup();
    if ids.is_empty() {
        return;
    }
    std::thread::spawn(move || {
        let sessions = crate::agents::scan_all_with_paths();
        for id in ids {
            let result = (|| -> Result<(), String> {
                let session = sessions
                    .iter()
                    .find(|(session, _)| session.id == id)
                    .map(|(session, _)| session)
                    .ok_or("saved conversation not found")?;
                // The normal launch resolver enforces ownership and uses the
                // saved engine/provider/permissions. No pasted command or prompt.
                let plan = crate::launch::resolve_result(crate::launch::LaunchRequest::Resume {
                    session_id: id.clone(),
                })?;
                let mut launch = crate::tabs::TabLaunch::new(
                    &session.title,
                    &id,
                    crate::remote::model::TerminalSize::try_new(120, 40)
                        .map_err(|e| e.to_string())?,
                )
                .with_cwd(&session.project_path)
                .with_command(plan.command)
                .with_session_id(&id)
                .with_resumed_id(&id)
                .with_agent_id(plan.agent_id);
                if let (Some(provider), Some(model)) = (plan.env_provider, plan.env_model) {
                    launch = launch.with_environment(provider, model);
                }
                tabs.open_desktop(launch).map_err(|e| e.to_string())?;
                Ok(())
            })();
            match result {
                Ok(()) => crate::diag!("restart", "reopened saved session {id}"),
                Err(error) => crate::diag!("restart", "could not reopen {id}: {error}"),
            }
        }
    });
}
