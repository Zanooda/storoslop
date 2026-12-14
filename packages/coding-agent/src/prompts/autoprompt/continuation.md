<system-reminder>
Autoprompt run (`{{root}}`) is still active and cannot yield as complete yet:
{% for reason in reasons %}
- {{reason}}
{% endfor %}

Continue executing the Autoprompt loop until every roadmap item is delivered, `ap-goal-checker` has rendered a final PASS recorded in `GATELOG.md`, and zero subagents remain running — or emit a final `FAILED: <numbered reasons>` verdict if genuinely unrecoverable. Do not ask the user for manual continuation.
</system-reminder>
