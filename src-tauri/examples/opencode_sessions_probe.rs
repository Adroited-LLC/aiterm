//! Read-only compatibility probe; never launches a model or changes sessions.
use aiterm_lib::sessions::SessionProvider;

fn main() {
    let sessions = aiterm_lib::opencode::sessions();
    println!("OpenCode sessions found: {}", sessions.len());
    for session in sessions {
        let resolved = aiterm_lib::opencode::OpencodeSessions
            .find_session_file(&session.id)
            .is_some();
        let messages = aiterm_lib::opencode::messages(&session.id);
        let model = aiterm_lib::opencode::session_model(&session.id);
        let detail = aiterm_lib::opencode::OpencodeSessions.detail(&session.id);
        println!(
            "{} | {} | resolved={} | turns={} | model={} | tool_calls={}",
            session.id,
            session.title,
            resolved,
            messages.len(),
            model
                .map(|(provider, model)| format!("{provider}/{model}"))
                .unwrap_or_else(|| "unknown".into()),
            detail.map(|d| d.tool_calls).unwrap_or(0),
        );
        assert!(resolved, "listed session must resolve");
    }
}
