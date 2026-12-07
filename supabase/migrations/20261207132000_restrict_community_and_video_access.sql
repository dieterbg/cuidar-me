BEGIN;

CREATE SCHEMA IF NOT EXISTS private;
GRANT USAGE ON SCHEMA private TO authenticated;

CREATE FUNCTION private.can_read_cuidarme_community() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT NOT coalesce((auth.jwt()->>'is_anonymous')::boolean, false)
      AND EXISTS (
          SELECT 1 FROM public.profiles AS profile
          WHERE profile.id = auth.uid()
            AND (
                profile.role::text IN ('admin', 'equipe_saude')
                OR (profile.role::text = 'paciente' AND EXISTS (
                    SELECT 1 FROM public.patients AS patient
                    WHERE patient.user_id = profile.id AND patient.status::text = 'active'
                      AND patient.height_cm IS NOT NULL
                ))
            )
      );
$$;

CREATE FUNCTION private.can_read_cuidarme_video(is_active boolean, eligible_plans public.patient_plan[])
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT NOT coalesce((auth.jwt()->>'is_anonymous')::boolean, false)
      AND EXISTS (
          SELECT 1 FROM public.profiles AS profile
          WHERE profile.id = auth.uid()
            AND (
                profile.role::text IN ('admin', 'equipe_saude', 'assistente')
                OR (profile.role::text = 'paciente' AND is_active AND EXISTS (
                    SELECT 1 FROM public.patients AS patient
                    WHERE patient.user_id = profile.id AND patient.status::text = 'active'
                      AND patient.plan = ANY (eligible_plans)
                ))
            )
      );
$$;

REVOKE ALL ON FUNCTION private.can_read_cuidarme_community() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION private.can_read_cuidarme_video(boolean, public.patient_plan[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.can_read_cuidarme_community() TO authenticated;
GRANT EXECUTE ON FUNCTION private.can_read_cuidarme_video(boolean, public.patient_plan[]) TO authenticated;

-- Keep the patient foreign key for historical comments and record staff authors separately.
ALTER TABLE public.community_comments ALTER COLUMN author_id DROP NOT NULL;
ALTER TABLE public.community_comments
    ADD COLUMN author_profile_id uuid REFERENCES public.profiles(id) ON DELETE CASCADE,
    ADD CONSTRAINT community_comments_single_author CHECK (num_nonnulls(author_id, author_profile_id) = 1);

ALTER TABLE public.community_topics ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.community_comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.videos ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.community_topics, public.community_comments, public.reactions, public.videos
    FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.community_topics, public.community_comments, public.videos
    FROM authenticated;
GRANT SELECT ON public.community_topics, public.community_comments, public.reactions, public.videos
    TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.community_topics, public.community_comments, public.videos
    TO service_role;

-- Restrictive policies also fence projects with permissive policies left by older migrations.
CREATE POLICY app_community_topics_read ON public.community_topics FOR SELECT TO authenticated
    USING (true);
CREATE POLICY app_community_topics_read_scope ON public.community_topics AS RESTRICTIVE FOR SELECT TO authenticated
    USING ((SELECT private.can_read_cuidarme_community()));
CREATE POLICY app_community_comments_read ON public.community_comments FOR SELECT TO authenticated
    USING (true);
CREATE POLICY app_community_comments_read_scope ON public.community_comments AS RESTRICTIVE FOR SELECT TO authenticated
    USING ((SELECT private.can_read_cuidarme_community()));
CREATE POLICY app_community_reactions_scope ON public.reactions AS RESTRICTIVE FOR ALL TO authenticated
    USING ((SELECT private.can_read_cuidarme_community()))
    WITH CHECK ((SELECT private.can_read_cuidarme_community()));
CREATE POLICY app_videos_read ON public.videos FOR SELECT TO authenticated USING (true);
CREATE POLICY app_videos_read_scope ON public.videos AS RESTRICTIVE FOR SELECT TO authenticated
    USING (private.can_read_cuidarme_video(is_active, eligible_plans));


-- Register the recommendation and the internal conversation entry together.
CREATE FUNCTION public.recommend_education_video(p_actor_id uuid, p_patient_id uuid, p_video_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
    v_plan public.patient_plan;
    v_title text;
    v_text text;
    v_recorded_at timestamptz := statement_timestamp();
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.profiles
        WHERE id = p_actor_id AND role::text IN ('admin', 'equipe_saude')
    ) THEN
        RETURN false;
    END IF;

    SELECT plan INTO v_plan FROM public.patients
        WHERE id = p_patient_id AND status::text = 'active' FOR UPDATE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;

    SELECT title INTO v_title FROM public.videos
        WHERE id = p_video_id AND is_active AND v_plan = ANY (eligible_plans) FOR SHARE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;

    v_text := format('Vídeo recomendado pela equipe: "%s". Disponível na área Educação do portal.', v_title);
    INSERT INTO public.sent_videos (patient_id, video_id, sent_at)
        VALUES (p_patient_id, p_video_id, v_recorded_at);
    INSERT INTO public.messages (patient_id, sender, text, created_at)
        VALUES (p_patient_id, 'me', v_text, v_recorded_at);
    UPDATE public.patients SET last_message = v_text, last_message_timestamp = v_recorded_at
        WHERE id = p_patient_id;
    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.recommend_education_video(uuid, uuid, uuid)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recommend_education_video(uuid, uuid, uuid) TO service_role;

COMMIT;
