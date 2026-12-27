# Collabora Online for Raven Drive: the maker's image plus a start step that
# writes the WOPI proof key from EDITOR_PROOF_KEY. See docs/collabora.md.
FROM busybox:1.37.0-musl@sha256:ab3c17bffe320906cb217e1ef8d840a2c188a4a133b53216f6f10acb6360981d AS tools
RUN mkdir /out && : > /out/proof_key && chmod 600 /out/proof_key

FROM collabora/code:26.04.7.1.1@sha256:4bd55e0ce1d019bd491c661136c69eac51d8e2d0b273ce3d3da33f54f2fc798d

# The base image has no shell, so a static one comes along for the start step.
COPY --from=tools /bin/busybox /usr/local/bin/busybox
COPY --chmod=755 start.sh /usr/local/bin/start-editor.sh
# An empty file the server's own user owns; the key is written at start only.
COPY --from=tools --chown=1001:1001 --chmod=600 /out/proof_key /etc/coolwsd/proof_key

USER 1001

# Same command as the base image's entrypoint, behind the start step.
ENTRYPOINT ["/usr/local/bin/busybox", "sh", "/usr/local/bin/start-editor.sh", \
  "/usr/bin/coolwsd", "--use-env-vars", \
  "--o:sys_template_path=/opt/cool/systemplate", \
  "--o:child_root_path=/opt/cool/child-roots", \
  "--o:file_server_root_path=/usr/share/coolwsd", \
  "--o:cache_files.path=/opt/cool/cache", \
  "--o:logging.color=false", \
  "--o:stop_on_config_change=true"]
