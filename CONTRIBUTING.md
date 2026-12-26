# Contributing to portracker

Thanks for your interest in contributing to portracker. portracker stays focused on being a lightweight, self-hosted, real-time port monitoring and discovery dashboard.

## Before Opening a Large PR

- Open an issue first to discuss new subsystems, database schema additions, or multi-PR changes before building them.
- Keep each pull request scoped to one focused fix or feature so review and testing stay manageable.
- Avoid duplicating existing collectors, attribution helpers, notes, or probe modules.

## Code & Validation

- Use JavaScript/JSX (no TypeScript) and keep files concise.
- Run checks before opening a PR:
  - `npm run lint`
  - `npm --prefix frontend run lint`
  - `npm test -- --runInBand`
  - `npm run test:release`
  - `npm run test:frontend`
  - `npm --prefix frontend run build`
- Add focused regression tests for bug fixes and security changes.

## Security Reports

Please report security issues privately through GitHub Security Advisories instead of opening a public issue. See [`SECURITY.md`](SECURITY.md) for details.
