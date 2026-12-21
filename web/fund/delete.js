// Delete page form (static asset): DELETE /api/campaigns/<cid> with the edit token.
(() => {
  const $ = (id) => document.getElementById(id);
  $("del").addEventListener("click", async () => {
    const m = $("pg").value.trim().match(/(?:\/p\/)?([a-z2-9]{8})(?:\/|$)/);
    const out = $("out"); out.hidden = false;
    if (!m) { out.textContent = "That does not look like a campaign link or id."; return; }
    if (!$("code").value.trim()) { out.textContent = "Please enter the delete code."; return; }
    $("del").disabled = true;
    try {
      const r = await fetch("./api/campaigns/" + m[1], { method: "DELETE", headers: { "x-edit-token": $("code").value.trim() } });
      out.textContent = r.ok ? "Deleted. The page now shows that it was removed." : r.status === 404 ? "No page with that id and code." : "Could not delete (error " + r.status + "). Please try again.";
    } catch (e) { out.textContent = "No connection. Please try again."; }
    $("del").disabled = false;
  });
})();
