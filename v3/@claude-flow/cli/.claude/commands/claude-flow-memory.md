---
name: claude-flow-memory
description: Interact with Claude-Flow memory system
---

# 🧠 Claude-Flow Memory System

The memory system provides persistent storage for cross-session and cross-agent collaboration with CRDT-based conflict resolution.

## Store Information
```bash
# Store with default namespace
./claude-flow memory store --key "key" --value "value"

# Store with specific namespace
./claude-flow memory store --key "architecture_decisions" --value "microservices with API gateway" --namespace arch
```

## Query Memory
```bash
# Search across all namespaces
./claude-flow memory search --query "authentication"

# Search with filters
./claude-flow memory search --query "API design" --namespace arch --limit 10
```

## Memory Statistics
```bash
# Show overall statistics
./claude-flow memory stats

# List entries in one namespace
./claude-flow memory list --namespace project
```

## Export/Import
```bash
# Export all memory
./claude-flow memory export --output full-backup.json

# Export specific namespace
./claude-flow memory export --output project-backup.json --namespace project

# Import memory
./claude-flow memory import --input backup.json
```

## Cleanup Operations
```bash
# Preview expired (TTL) entries
./claude-flow memory cleanup --dry-run

# Delete expired (TTL) entries in one namespace
./claude-flow memory cleanup --namespace temp
```

## 🗂️ Namespaces
- **default** - General storage
- **agents** - Agent-specific data and state
- **tasks** - Task information and results
- **sessions** - Session history and context
- **swarm** - Swarm coordination and objectives
- **project** - Project-specific context
- **spec** - Requirements and specifications
- **arch** - Architecture decisions
- **impl** - Implementation notes
- **test** - Test results and coverage
- **debug** - Debug logs and fixes

## 🎯 Best Practices

### Naming Conventions
- Use descriptive, searchable keys
- Include timestamp for time-sensitive data
- Prefix with component name for clarity

### Organization
- Use namespaces to categorize data
- Store related data together
- Keep values concise but complete

### Maintenance
- Regular backups with export
- Clean old data periodically
- Monitor storage statistics
- Compress large values

## Examples

### Store SPARC context:
```bash
./claude-flow memory store --key "spec_auth_requirements" --value "OAuth2 + JWT with refresh tokens" --namespace spec
./claude-flow memory store --key "arch_api_design" --value "RESTful microservices with GraphQL gateway" --namespace arch
./claude-flow memory store --key "test_coverage_auth" --value "95% coverage, all tests passing" --namespace test
```

### Query project decisions:
```bash
./claude-flow memory search --query "authentication" --namespace arch --limit 5
./claude-flow memory search --query "test results" --namespace test
```

### Backup project memory:
```bash
./claude-flow memory export --output project-$(date +%Y%m%d).json --namespace project
```
