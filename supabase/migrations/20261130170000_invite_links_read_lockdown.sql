-- invite_links: stop anonymous enumeration of live invite codes.
--
-- 20261130160000 dropped "Anyone can read active invite links", but the LIVE policy has a
-- different name: "Read invite links" (TO public — i.e. incl. anon) exposing every active,
-- unexpired, unexhausted code to the publishable key (verified: anon REST read returned a
-- live code). That made the verify-invite rate limit pointless.
--
-- All invite flows (verify-invite, consume-invite, send-invite-email) use the service role,
-- and the frontend never reads this table directly, so public read access is not needed.
-- Creators keep read access to the codes they created.

DROP POLICY IF EXISTS "Read invite links" ON public.invite_links;
DROP POLICY IF EXISTS "Creators can read own invite links" ON public.invite_links;
CREATE POLICY "Creators can read own invite links" ON public.invite_links
  FOR SELECT TO authenticated
  USING (created_by = (SELECT auth.uid()));
