create or replace function soundpub.can_write_public_media(bucket text, object_name text, object_owner text, creating boolean default false)
returns boolean
language plpgsql stable security definer
set search_path = ''
as $$
declare
  actor_id uuid := auth.uid();
  path_owner text := split_part(object_name, '/', 1);
  avatar_subject uuid;
begin
  if bucket not in ('avatars', 'label-logos', 'iccn-gallery', 'audio-clips') then
    return true;
  end if;
  if bucket = 'avatars' then
    select profile.id into avatar_subject from soundpub.profiles profile
    where profile.id::text = path_owner;
    if avatar_subject is null and not exists (
      select 1 from soundpub.profiles profile where profile.id::text = object_owner
    ) then
      return true;
    end if;
    return actor_id is not null and (
      soundpub.is_admin(actor_id)
      or avatar_subject = actor_id
      or (avatar_subject is null and object_owner = actor_id::text)
      or (
        (soundpub.has_role(actor_id, 'label') or soundpub.has_role(actor_id, 'whitelabel'))
        and exists (select 1 from soundpub.profiles artist where artist.id=avatar_subject and artist.parent_label_id=actor_id)
      )
    );
  end if;
  return actor_id is not null and (
    soundpub.is_admin(actor_id)
    or (
      object_owner = actor_id::text
      and (bucket <> 'audio-clips' or path_owner = actor_id::text)
      and (not creating or bucket <> 'iccn-gallery')
    )
  );
end;
$$;

revoke all on function soundpub.can_write_public_media(text,text,text,boolean) from public, anon, authenticated;
grant execute on function soundpub.can_write_public_media(text,text,text,boolean) to authenticated;

create policy "SoundPub restrict public media creation" on storage.objects
as restrictive for insert to authenticated
with check (soundpub.can_write_public_media(bucket_id, name, owner_id, true));

create policy "SoundPub restrict public media updates" on storage.objects
as restrictive for update to authenticated
using (soundpub.can_write_public_media(bucket_id, name, owner_id))
with check (soundpub.can_write_public_media(bucket_id, name, owner_id));

create policy "SoundPub restrict public media deletion" on storage.objects
as restrictive for delete to authenticated
using (soundpub.can_write_public_media(bucket_id, name, owner_id));
