create or replace function soundpub.role_management_mfa_ready()
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select auth.uid() is not null and (
    coalesce(auth.jwt()->>'aal', '') = 'aal2'
    or not exists (
      select 1 from auth.mfa_factors factor
      where factor.user_id = auth.uid() and factor.status = 'verified'
    )
  );
$$;

revoke all on function soundpub.role_management_mfa_ready() from public, anon;
grant execute on function soundpub.role_management_mfa_ready() to authenticated;

drop policy "Admins can manage permitted roles" on soundpub.user_roles;

create policy "Admins can insert permitted roles" on soundpub.user_roles
for insert to authenticated with check (
  (select soundpub.is_admin(auth.uid()) and soundpub.role_management_mfa_ready())
  and user_id <> (select auth.uid())
  and ((select soundpub.is_superadmin(auth.uid())) or (role <> 'superadmin' and not soundpub.is_superadmin(user_id)))
);

create policy "Admins can update permitted roles" on soundpub.user_roles
for update to authenticated using (
  (select soundpub.is_admin(auth.uid()) and soundpub.role_management_mfa_ready())
  and user_id <> (select auth.uid())
  and ((select soundpub.is_superadmin(auth.uid())) or (role <> 'superadmin' and not soundpub.is_superadmin(user_id)))
) with check (
  (select soundpub.is_admin(auth.uid()) and soundpub.role_management_mfa_ready())
  and user_id <> (select auth.uid())
  and ((select soundpub.is_superadmin(auth.uid())) or (role <> 'superadmin' and not soundpub.is_superadmin(user_id)))
);

create policy "Admins can delete permitted roles" on soundpub.user_roles
for delete to authenticated using (
  (select soundpub.is_admin(auth.uid()) and soundpub.role_management_mfa_ready())
  and user_id <> (select auth.uid())
  and ((select soundpub.is_superadmin(auth.uid())) or (role <> 'superadmin' and not soundpub.is_superadmin(user_id)))
);

notify pgrst, 'reload schema';
