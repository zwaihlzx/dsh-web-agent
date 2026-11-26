import { login } from './local-api.js'

const form = document.querySelector('#login-form')
const username = document.querySelector('#username')
const password = document.querySelector('#password')
const button = form.querySelector('button')
const message = document.querySelector('#login-error')

button.disabled = false
form.addEventListener('submit', async (event) => {
  event.preventDefault()
  if (button.disabled) return
  button.disabled = true
  message.hidden = true
  try {
    await login(username.value.trim(), password.value)
    window.location.replace('/')
  } catch (error) {
    message.textContent = error instanceof TypeError ? '暂时无法连接研究助手，请稍后重试。' : error.message
    message.hidden = false
    button.disabled = false
    password.select()
  }
})
