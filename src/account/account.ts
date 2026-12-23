import { createClient, type AuthError, type SupabaseClient } from '@supabase/supabase-js'
import { SUPABASE_ANON_KEY, SUPABASE_URL } from './config'
import { forgetSchoolLibrary } from '../library/school'

// Accounts: administrator, teachers and students. Anyone can ask for access; the
// administrator accepts the request before the app opens for them.

export type Role = 'admin' | 'teacher' | 'student'
export type Status = 'pending' | 'approved' | 'rejected' | 'paused'

export interface Profile {
  id: string
  email: string
  nombre: string
  apellidos: string
  telefono: string
  role: Role
  status: Status
  created_at: string
}

export interface Registration {
  nombre: string
  apellidos: string
  telefono: string
  email: string
  password: string
  role: 'teacher' | 'student'
}

export const ROLE_NAMES: Record<Role, string> = { admin: 'Administrador', teacher: 'Profesor', student: 'Alumno' }

export const MIN_PASSWORD = 6

export const EMPTY_REGISTRATION: Registration = { nombre: '', apellidos: '', telefono: '', email: '', password: '', role: 'student' }

let client: SupabaseClient | null = null

/** The connection to the accounts server, or null when the app runs without accounts. */
export function accounts(): SupabaseClient | null {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) return null
  client ??= createClient(SUPABASE_URL, SUPABASE_ANON_KEY)
  return client
}

export function server(): SupabaseClient {
  const supabase = accounts()
  if (!supabase) throw new Error('Notelisa no tiene cuentas configuradas')
  return supabase
}

export function fullName(profile: Pick<Profile, 'nombre' | 'apellidos'>): string {
  return `${profile.nombre} ${profile.apellidos}`.trim()
}

/** What is wrong with a registration form, in words for the person filling it in; null if nothing. */
export function registrationProblem(form: Registration): string | null {
  if (!form.nombre.trim() || !form.apellidos.trim()) return 'Escribe tu nombre y tus apellidos.'
  if (form.telefono.replace(/\D/g, '').length < 9) return 'Escribe un teléfono de al menos 9 números.'
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim())) return 'Ese email no parece correcto.'
  if (form.password.length < MIN_PASSWORD) return `La contraseña necesita al menos ${MIN_PASSWORD} caracteres.`
  return null
}

/** Server errors in plain Spanish. */
export function errorMessage(error: Pick<AuthError, 'code' | 'message'> | null | undefined): string {
  switch (error?.code) {
    case 'invalid_credentials': return 'El email o la contraseña no son correctos.'
    case 'user_already_exists':
    case 'email_exists': return 'Ya hay una cuenta con ese email. Prueba a entrar.'
    case 'email_not_confirmed': return 'Antes de entrar, confirma tu email con el enlace que te hemos enviado.'
    case 'weak_password': return `La contraseña es demasiado corta o sencilla (mínimo ${MIN_PASSWORD} caracteres).`
    case 'over_email_send_rate_limit':
    case 'over_request_rate_limit': return 'Demasiados intentos seguidos. Espera unos minutos y vuelve a probar.'
  }
  return 'No se ha podido conectar. Revisa la conexión a internet y vuelve a probar.'
}

export async function signIn(email: string, password: string): Promise<string | null> {
  const { error } = await server().auth.signInWithPassword({ email: email.trim(), password })
  return error ? errorMessage(error) : null
}

/** Sends a request for access. needsEmail: the server asks to confirm the email first. */
export async function register(form: Registration): Promise<{ error: string | null; needsEmail: boolean }> {
  const { email, password, ...data } = form
  const { data: result, error } = await server().auth.signUp({
    email: email.trim(),
    password,
    options: { data: { nombre: data.nombre.trim(), apellidos: data.apellidos.trim(), telefono: data.telefono.trim(), role: data.role } },
  })
  if (error) return { error: errorMessage(error), needsEmail: false }
  // With email confirmation on, an existing email comes back as a user without identities.
  if (result.user && result.user.identities?.length === 0) return { error: errorMessage({ code: 'user_already_exists', message: '' }), needsEmail: false }
  return { error: null, needsEmail: !result.session }
}

/**
 * The administrator creates an account that can be used straight away. A second
 * connection that keeps no session, so the administrator stays signed in.
 */
export async function createAccount(form: Registration): Promise<string | null> {
  const separate = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: 'notelisa.newAccount' },
  })
  const { email, password, ...data } = form
  const { data: result, error } = await separate.auth.signUp({
    email: email.trim(),
    password,
    options: { data: { nombre: data.nombre.trim(), apellidos: data.apellidos.trim(), telefono: data.telefono.trim(), role: data.role } },
  })
  if (error) return errorMessage(error)
  if (!result.user || result.user.identities?.length === 0) return errorMessage({ code: 'user_already_exists', message: '' })
  try {
    await answerRequest(result.user.id, { status: 'approved', role: data.role })
  } catch {
    return 'La cuenta se ha creado pero no se ha podido aceptar. Acéptala en la lista de solicitudes.'
  }
  return null
}

/** What someone typed to recover their password: an email, a phone number, or neither. */
export type RecoveryTarget = { kind: 'email'; email: string } | { kind: 'phone'; phone: string } | null

export function recoveryTarget(text: string): RecoveryTarget {
  const value = text.trim()
  if (value.includes('@')) return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? { kind: 'email', email: value } : null
  return value.replace(/\D/g, '').length >= 9 && /^[\d\s()+.-]+$/.test(value) ? { kind: 'phone', phone: value } : null
}

/** Where the link in the email takes them: back to Notelisa, which then asks for the new password. */
export function recoveryAddress(): string {
  return new URL(import.meta.env.BASE_URL, window.location.origin).href
}

/**
 * Emails a link to choose a new password. With a phone number, the server looks up the
 * account and writes to its email. It never says whether the account exists.
 */
export async function sendPasswordReset(text: string): Promise<string | null> {
  const target = recoveryTarget(text)
  if (!target) return 'Escribe el email o el teléfono con el que te diste de alta.'
  if (target.kind === 'email') {
    const { error } = await server().auth.resetPasswordForEmail(target.email, { redirectTo: recoveryAddress() })
    return error ? errorMessage(error) : null
  }
  const { error } = await server().functions.invoke('recuperar-contrasena', { body: { telefono: target.phone, volver: recoveryAddress() } })
  return error ? 'No se ha podido enviar con el teléfono. Prueba a escribir tu email.' : null
}

/** Changes the signed-in person's password; null when done, or what went wrong. */
export async function changePassword(password: string): Promise<string | null> {
  if (password.length < MIN_PASSWORD) return `La contraseña necesita al menos ${MIN_PASSWORD} caracteres.`
  const { error } = await server().auth.updateUser({ password })
  if (error?.code === 'same_password') return 'Esa ya es tu contraseña. Escribe una distinta.'
  return error ? errorMessage(error) : null
}

export async function signOut(): Promise<void> {
  forgetSchoolLibrary()
  await server().auth.signOut()
}

export async function loadProfile(id: string): Promise<Profile | null> {
  const { data } = await server().from('profiles').select('*').eq('id', id).maybeSingle()
  return (data as Profile | null) ?? null
}

/** Requests waiting for the administrator, oldest first. */
export async function pendingRequests(): Promise<Profile[]> {
  const { data, error } = await server().from('profiles').select('*').eq('status', 'pending').order('created_at')
  if (error) throw error
  return (data ?? []) as Profile[]
}

export type ProfileChanges = Pick<Profile, 'nombre' | 'apellidos' | 'telefono' | 'role'>

/** What is wrong with edited details; null if nothing. */
export function changesProblem(changes: ProfileChanges): string | null {
  if (!changes.nombre.trim() || !changes.apellidos.trim()) return 'Escribe el nombre y los apellidos.'
  if (changes.telefono.replace(/\D/g, '').length < 9) return 'Escribe un teléfono de al menos 9 números.'
  return null
}

/** The administrator corrects someone's details or changes them between student and teacher. */
export async function updateProfile(id: string, changes: ProfileChanges): Promise<void> {
  const clean = { ...changes, nombre: changes.nombre.trim(), apellidos: changes.apellidos.trim(), telefono: changes.telefono.trim() }
  const { error } = await server().from('profiles').update(clean).eq('id', id)
  if (error) throw error
}

export async function answerRequest(id: string, answer: { status: 'approved'; role: Role } | { status: 'rejected' | 'paused' }): Promise<void> {
  const { error } = await server().from('profiles').update(answer).eq('id', id)
  if (error) throw error
}
