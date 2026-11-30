import { login, register } from './local-api.js'

const form = document.querySelector('#login-form')
const username = document.querySelector('#username')
const password = document.querySelector('#password')
const confirmation = form.elements.namedItem('confirmPassword')
const button = form.querySelector('button')
const message = document.querySelector('#login-error')

button.disabled = false
form.addEventListener('submit', async (event) => {
  event.preventDefault()
  if (button.disabled) return
  if (confirmation && confirmation.value !== password.value) {
    message.textContent = '两次输入的密码不一致'
    message.hidden = false
    confirmation.focus()
    return
  }
  button.disabled = true
  message.hidden = true
  try {
    await (confirmation ? register : login)(username.value.trim(), password.value)
    window.location.replace('/')
  } catch (error) {
    message.textContent = error instanceof TypeError ? '暂时无法连接研究助手，请稍后重试。' : error.message
    message.hidden = false
    button.disabled = false
    password.select()
  }
})
