# License & Open Core Model

## License

This project is licensed under the **GNU Affero General Public License v3.0** (AGPL-3.0). See the [LICENSE](../LICENSE) file for the full text.

The AGPL-3.0 requires that:

- Source code must be made available to users who interact with the software over a network
- Modifications must be released under the same license
- Copyright and license notices must be preserved

## Open-Core Model

This project follows an **open-core model** similar to CVAT (Computer Vision Annotation Tool):

- **OSS core**: The entire monorepo (dashboard, ingestion API, extension, CLI, all packages) is open source under AGPL-3.0 and fully self-hostable
- **Operator self-hosts**: The operator (you) runs your own instance — this is not a shared multi-tenant SaaS. You deploy to your own infrastructure (Vercel, Docker, bare metal, etc.)
- **No proprietary features**: There are no closed-source "enterprise" modules gated behind a license key. The full feature set is in the open-source repository

The intended deployment model: a team or individual self-hosts the dashboard to monitor their own AI subscription and API usage across providers.

## Contribution Stance

Contributions are welcome under the following terms:

- All contributions are licensed under AGPL-3.0 (same as the project)
- Contributors must have the right to license their contributions under AGPL-3.0
- The project does not require a CLA (Contributor License Agreement) that assigns rights beyond AGPL-3.0

## Trademark & Hosted-Fork Stance

- The project name and any associated logos are not trademarked
- You are free to fork, modify, and self-host the project under the AGPL-3.0 terms
- If you offer a hosted version of a fork, the AGPL-3.0 requires you to make the source code (including your modifications) available to your users
- You may not imply official endorsement or affiliation with the original project when offering a hosted fork

## What AGPL-3.0 Means for Self-Hosters

If you self-host this project for your own team (internal use):

- You do **not** need to publish your configuration, environment variables, or deployment scripts
- If you modify the source code and your team accesses it over a network, you must make the modified source available to those users
- If you do not modify the source code, you simply need to provide a link to the upstream repository

If you offer this project as a hosted service to third parties:

- You must make the complete source code (including modifications) available to those users
- This is the key distinction of AGPL vs GPL — network use triggers the source-sharing requirement
