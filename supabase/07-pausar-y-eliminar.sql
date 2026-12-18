-- Notelisa: pausar el acceso de una cuenta (y reactivarlo) o eliminarla del todo.
-- Pegar entero en Supabase → SQL Editor → Run. Se puede volver a ejecutar sin problema.

-- Nuevo estado «en pausa»: la cuenta sigue existiendo con sus profesores, tareas y
-- progreso, pero no puede entrar hasta que el admin la reactive.
alter table public.profiles drop constraint if exists profiles_status_check;
alter table public.profiles add constraint profiles_status_check
  check (status in ('pending', 'approved', 'rejected', 'paused'));

-- Eliminar una cuenta: se borra el usuario y, en cascada, su ficha, sus parejas de
-- profesor y alumno, sus tareas, sus cuadernos y su progreso. Solo el admin, y nunca
-- a sí mismo ni a otro admin.
create or replace function public.delete_account(target uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then
    raise exception 'Solo el administrador puede eliminar cuentas';
  end if;
  if target = auth.uid() or exists (select 1 from public.profiles where id = target and role = 'admin') then
    raise exception 'No se puede eliminar una cuenta de administrador';
  end if;
  delete from auth.users where id = target;
end;
$$;

revoke all on function public.delete_account(uuid) from public, anon;
grant execute on function public.delete_account(uuid) to authenticated;
